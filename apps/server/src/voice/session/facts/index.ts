import type { LineId, Request } from '@hear-my-cart/contracts';
import { isPaise, toQuantity } from '@hear-my-cart/domain/money';

import type { BasketFacts, BasketView, LineFacts, Question } from '../../../services/facade.js';
import type { CreateSpokenFacts } from './types.js';

export type {
  CreateSpokenFacts,
  FactsSession,
  SaidLine,
  SpokenFacts,
  SpokenFactsDeps,
  SpokenFactsWords,
} from './types.js';

/*
 * The record of a call's spoken facts (`types.ts` is its contract), and what a line tells it about
 * its own words (`Utterance.states`).
 */

/**
 * The record built today: it is told of every notice and every line, keeps nothing, reads nothing
 * and says nothing. The feed-loss notice for a stale source and the correction of a value that was
 * stale as it was said are not built.
 */
export const createSpokenFacts: CreateSpokenFacts = () =>
  Object.freeze({
    noticed: () => undefined,
    said: () => undefined,
    stop: () => undefined,
  });

const NONE: readonly Question[] = Object.freeze([]);

const TOTAL: Question = Object.freeze({ field: 'total' });

type Field = Question['field'];

const isQuantity = (value: number): boolean => toQuantity(value).ok;

/** True when an answer about this line gives the fact asked about. */
function givenOf(view: BasketFacts, line: LineFacts, field: Field): boolean {
  const { quantity, unitPricePaise, discountPaise, linePricePaise } = line;
  switch (field) {
    case 'quantity':
      return isQuantity(quantity);
    case 'size':
      return true;
    case 'unitPrice':
      return view.pricesComplete && isPaise(unitPricePaise);
    case 'discount':
      return view.discountsComplete && isPaise(discountPaise);
    case 'linePrice':
      return (
        view.pricesComplete &&
        view.discountsComplete &&
        isPaise(linePricePaise) &&
        isPaise(discountPaise) &&
        isQuantity(quantity)
      );
    default:
      return false;
  }
}

/** The line with this ID, on the bill or taken off it; undefined when the view does not hold it. */
function lineIn(view: BasketFacts, lineId: LineId): LineFacts | undefined {
  const held = (line: LineFacts): boolean => line.lineId === lineId;
  return view.lines.find(held) ?? view.removed.find(held);
}

/**
 * The line the item of this line has on the bill now: the line itself, or the one its item was
 * scanned again as; undefined when the item is off the bill.
 */
function lineOnBill(view: BasketFacts, line: LineFacts): LineFacts | undefined {
  if (line.quantity > 0) return line;
  const { sku, variant } = line.item;
  return view.lines.find(
    ({ item, quantity }) => quantity > 0 && item.sku === sku && item.variant === variant,
  );
}

/** What the answer to a question about one line states; null for nothing. */
function statedOfLine(view: BasketFacts, lineId: LineId, question: Question): Question | null {
  const asked = lineIn(view, lineId);
  if (asked === undefined) return null;
  const line = lineOnBill(view, asked);
  if (line === undefined) return { field: 'quantity', lineId };
  return givenOf(view, line, question.field) ? question : null;
}

/** What the answer to one question states; null for nothing. */
function statedByAnswer(view: BasketFacts, question: Question): Question | null {
  const { field, lineId } = question;
  switch (field) {
    case 'total': {
      const complete = view.pricesComplete && view.discountsComplete;
      return complete && isPaise(view.totalPaise) ? question : null;
    }
    case 'repeats':
      return view.lines.every(({ quantity }) => isQuantity(quantity)) ? question : null;
    case 'changes':
      return question;
    case 'discount': {
      if (lineId !== undefined) return statedOfLine(view, lineId, question);
      const sayable = view.lines.every(({ discountPaise }) => isPaise(discountPaise));
      return view.discountsComplete && sayable ? question : null;
    }
    default:
      return lineId === undefined ? null : statedOfLine(view, lineId, question);
  }
}

/**
 * What the answers to these questions state of the bill, in order, for words that the answer
 * template (`queryAnswer` in `templates/query`) gave from this view. Words that only say why a fact
 * cannot be given state nothing. So, from a view that is not available, nothing; and otherwise:
 * - `total`: itself, also on an empty bill. Nothing while the store's prices or its discounts are
 *   incomplete. The same holds for the review total and for the notice that it no longer stands,
 *   whose total is this answer; the state of the basket said beside it answers no question.
 * - `repeats`: itself, also when every quantity is one and when no item is on the bill.
 * - `changes`: itself, always. With no change yet, that is what a correction would correct. With
 *   discounts incomplete, the words leave out the amount of a discount that changed, and still say
 *   which items changed last, which is what a correction would correct.
 * - `discount` with no line: itself, also when no discount is listed. Nothing while the discounts
 *   are incomplete.
 * - `quantity`, `size`, `unitPrice`, `linePrice`, and `discount` of a line: nothing when no line is
 *   given, as the words then ask which item is meant. Otherwise by where the line is:
 *   - on the bill: itself, and for `discount` also when none is listed. Nothing for `unitPrice`
 *     while the prices are incomplete, for `discount` while the discounts are, and for `linePrice`
 *     while either is. The answer to `linePrice` also gives the quantity and the discount it
 *     counts: it states `linePrice` alone, whose answer corrects all three;
 *   - off the bill: the `quantity` of the line, whichever was asked. The words say only that the
 *     item is no longer on the bill, as the answer to `quantity` does, so that is what a correction
 *     would correct; no size, price or discount was said;
 *   - off the bill, and its item scanned again as another line: as for a line on the bill, from the
 *     line the item has now, under the line asked about. When the fact asked about cannot be given,
 *     nothing: the words then say only that the item was removed and added again, which no later
 *     change makes untrue;
 *   - not in the view: nothing, as the words name no item.
 * An amount or a quantity that is out of range is never said, and not stated either.
 */
export function statedFrom(
  view: BasketView,
  ...questions: readonly Question[]
): readonly Question[] {
  if (!view.available) return NONE;
  return questions
    .map((question) => statedByAnswer(view, question))
    .filter((stated): stated is Question => stated !== null);
}

/**
 * The questions about the bill that the status of a request answers, for words that the status
 * template (`requestStatusAnswer` in `templates/query`) gave from this request and this view:
 * - verified: the quantity of the request's line, or the discount on it for a discount review, and
 *   with either the total, but for a change the cashier made by hand (`MANUAL`);
 * - reviewed with no change: the discount on the line or its unit price, whichever was reviewed, or
 *   for a discount the quantity alone once the line is off the bill;
 * - declined or withdrawn: the quantity of the line.
 * That the line is off the bill answers its quantity, and that no discount was added its discount:
 * both hold only while the bill shows so. When the line is off the bill and its item was scanned
 * again as another line, the quantity said is the new line's, stated under the request's own line;
 * when it cannot be said, only the total is stated, where the words give it. None for every other
 * status, for a line the view does not hold, and for an amount the store's data does not back,
 * which the words leave out.
 */
export function statedByStatus(request: Request | null, view: BasketView): readonly Question[] {
  if (request === null || !view.available) return NONE;
  const { lineId, kind, status } = request;
  const line = lineIn(view, lineId);
  if (line === undefined) return NONE;
  const onBill = line.quantity > 0;
  /** The line the item was scanned again as, once the request's own line is off the bill. */
  const again = onBill ? undefined : lineOnBill(view, line);
  /** The question about the line, when the bill gives its answer. */
  const about = (field: Field): readonly Question[] =>
    givenOf(view, again ?? line, field) ? [{ field, lineId }] : NONE;
  switch (status) {
    case 'VERIFIED': {
      const changed = kind === 'setQuantity' || kind === 'remove';
      const discounted = kind === 'discountReview' && onBill && line.discountPaise !== 0;
      const said = changed ? about('quantity') : discounted ? about('discount') : NONE;
      if (request.origin === 'MANUAL') return said;
      // With nothing said of the line, the words are only that the register confirmed the request.
      // That the item was scanned again is said, with the total, also when its quantity cannot be.
      const withTotal = said.length > 0 || (changed && again !== undefined);
      return withTotal ? [...said, ...statedFrom(view, TOTAL)] : NONE;
    }
    case 'REVIEWED_NO_CHANGE':
      if (kind === 'discountReview' && view.discountsComplete) {
        return about(onBill ? 'discount' : 'quantity');
      }
      return kind === 'priceReview' && onBill ? about('unitPrice') : NONE;
    case 'DECLINED':
    case 'WITHDRAWN':
      return about('quantity');
    default:
      return NONE;
  }
}
