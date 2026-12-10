import { MAX_QUANTITY, MIN_QUANTITY, type Intent, type Quantity } from '@hear-my-cart/contracts';
import type { Proposal } from '@hear-my-cart/domain/requests';

import {
  allowsRelative,
  askedCounts,
  asksOnlyForReview,
  asksToKeep,
  asksToRemove,
  changeDirection,
  countsIn,
  distinctCounts,
  everyCountIn,
  hasIndefiniteAmount,
  hasQuantityChangeCue,
  hasRelativeCue,
  isQuestionOnly,
  lineCountsIn,
  mayBeRelative,
  negatesAmount,
  reviewSubjectOf,
  saysBoth,
  speaksOfPrice,
  speaksOfRemoval,
  takesNothingAway,
  type Said,
} from './words.js';

/*
 * Relative changes, and the counts behind every change of a quantity. The model reports only the
 * count the caller said ("one fewer" is -1). The application computes the absolute target from the
 * line's current quantity and checks that it is from 0 to 99, so the proposal read back and sent
 * is always absolute. Every count a change carries must be one the caller said; a count the caller
 * did not say is never assumed, and the call asks "How many should remain?" instead.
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
  /** The words carry what the change needs. */
  | 'ok'
  /** No count was said, more than one, or an amount that is not one ("some"). */
  | 'howManyRemain'
  /** The words speak of a price or money: a quantity is never set from them. */
  | 'price'
  /** The proposal does not fit the words: the reply is unusable. */
  | 'unusable';

/** "Both" said of one line is a count of two: "remove both coffees". */
const BOTH = 2;

/**
 * A removal, proposed as such or as quantity zero. It is used only when the words ask for the
 * item to go: a verb of removal ("remove", "delete", "drop", "take off", "take out") said with no
 * count, with "all", or with the line's whole quantity ("remove two coffees" or "remove both
 * coffees" with two on the bill), or a count of zero or "none". Anything else is unusable: "make
 * the coffee two", "check the bread price", "remove none of the coffee", "remove the coffee but
 * keep the instant one", or "remove one coffee" with two on the bill. Every number said other
 * than zero must be the whole quantity, even one a negation reaches, and a negation that reaches
 * a count, "both" or "all" leaves the whole line unasked for ("remove the coffee, but not both",
 * "remove the coffee, not two"). An amount that is not a count ("take some of the coffee off")
 * asks how many should remain.
 */
function removalFits(said: Said, current: Quantity): DraftWordsCheck {
  const unasked = !asksToRemove(said) || negatesAmount(said) || asksToKeep(said);
  if (hasRelativeCue(said) || unasked) return 'unusable';
  if (hasIndefiniteAmount(said)) return 'howManyRemain';
  if (saysBoth(said) && current !== BOTH) return 'unusable';
  const counts = everyCountIn(said).filter((count) => count !== MIN_QUANTITY);
  return counts.every((count) => count === current) ? 'ok' : 'unusable';
}

/**
 * A review: used only when the words speak of its subject, a price, a cost or an amount of money
 * for a price review and a discount or an offer for a discount review, and ask for no change of a
 * quantity: no count of the line, no words of a removal and no words of a change by an amount.
 * "Make the coffee two" or "remove the bread" never become a review; "check the bread price" and
 * "make the bread eighty rupees" are a price review.
 */
function reviewFits(said: Said, subject: 'price' | 'discount'): DraftWordsCheck {
  if (reviewSubjectOf(said) !== subject) return 'unusable';
  const quantity = speaksOfRemoval(said) || hasRelativeCue(said) || lineCountsIn(said).length > 0;
  return quantity ? 'unusable' : 'ok';
}

/**
 * True when the words ask for no change of a quantity: their only task is a check or a review
 * ("can you check whether the coffee was changed to one?"), or they ask for nothing to be taken
 * away ("I want none of the coffee removed").
 */
function asksForNoChange(said: Said): boolean {
  return asksOnlyForReview(said) || takesNothingAway(said);
}

/**
 * Checks a proposed change against the caller's words and the line's current quantity:
 * - words of a change by an amount ("one fewer", "take one off") allow only a relative change,
 *   whose size must be the one count the words say and whose sign the way they say it goes
 *   ("fewer" takes away, "more" adds): an absolute reply, or a removal, is unusable, and so is a
 *   relative one when the words say more than one count ("take one off, I have two");
 * - an absolute quantity must be the count the words ask for ("make it one", "reduce it to one",
 *   "from three to one"); with no count said, or more than one and no target fixed with "to"
 *   ("make it one or two"), the call asks how many should remain;
 * - a relative change needs such words, or a verb of taking away with a count ("remove one
 *   coffee");
 * - a removal needs words that ask for the item to go (see `removalFits`);
 * - an amount that is not a count ("some", "a few") asks how many should remain;
 * - a count a negation reaches ("not two") or a time ("one moment") is no count (see `countsIn`);
 * - a change of a quantity never comes from words about a price, a discount or an offer, nor
 *   from words whose only task is a check, nor from words that ask for nothing to be taken away;
 * - a review needs words of its subject and none of a change of a quantity (see `reviewFits`).
 * The readback states the absolute target before anything is sent.
 */
export function checkDraftWords(intent: Intent, said: Said, current: Quantity): DraftWordsCheck {
  switch (intent.kind) {
    case 'quantityDraft': {
      if (speaksOfPrice(said)) return 'price';
      if (asksForNoChange(said) || hasRelativeCue(said)) return 'unusable';
      if (intent.absoluteQuantity === MIN_QUANTITY) return removalFits(said, current);
      if (mayBeRelative(said) || hasIndefiniteAmount(said)) return 'howManyRemain';
      const [count, ...others] = askedCounts(said);
      if (count === undefined || others.length > 0) return 'howManyRemain';
      return count === intent.absoluteQuantity ? 'ok' : 'unusable';
    }
    case 'relativeQuantityDraft': {
      if (speaksOfPrice(said)) return 'price';
      if (asksForNoChange(said)) return 'unusable';
      if (hasIndefiniteAmount(said)) return 'howManyRemain';
      if (!allowsRelative(said)) return 'unusable';
      if (changeDirection(said) !== (intent.delta > 0 ? 'up' : 'down')) return 'unusable';
      const [count, ...others] = distinctCounts(said);
      if (count === undefined) return 'howManyRemain';
      if (others.length > 0) return 'unusable';
      return count === Math.abs(intent.delta) ? 'ok' : 'unusable';
    }
    case 'removeDraft': {
      if (asksForNoChange(said)) return 'unusable';
      const fits = removalFits(said, current);
      return fits !== 'unusable' && speaksOfPrice(said) ? 'price' : fits;
    }
    case 'reviewDraft':
      return reviewFits(said, intent.subject);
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
