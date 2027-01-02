import {
  isAddition,
  isLineBound,
  type AddItemRequest,
  type LineId,
  type Request,
} from '@hear-my-cart/contracts';
import { isPaise, toQuantity } from '@hear-my-cart/domain/money';

import type {
  BasketFacts,
  BasketView,
  LineFacts,
  OpenQuestion,
  Question,
} from '../../../services/facade.js';
import { lineOfItem, requestedItem } from '../../templates/query/index.js';
import { openPieces } from '../../templates/query/open.js';

/*
 * What a line tells the call's record of spoken facts about its own words (`Utterance.states`): the
 * questions about the bill that the words answer.
 */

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
export function lineIn(view: BasketFacts, lineId: LineId): LineFacts | undefined {
  const held = (line: LineFacts): boolean => line.lineId === lineId;
  return view.lines.find(held) ?? view.removed.find(held);
}

/**
 * The line the item of this line has on the bill now: the line itself, or the one its item was
 * scanned again as; undefined when the item is off the bill. A line whose quantity cannot be told is
 * still on it: unknown is never zero.
 */
export function lineOnBill(view: BasketFacts, line: LineFacts): LineFacts | undefined {
  if (line.quantity !== 0) return line;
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
 *   whose total is this answer; the state of the basket said beside it answers no question. Said
 *   without its total, as a request's outcome gives it next, that notice states nothing.
 * - `repeats`: itself, also when every quantity is one and when no item is on the bill.
 * - `changes`: itself, always. With no change yet, that is what a correction would correct. With
 *   discounts incomplete, the words leave out the amount of a discount that changed, and still say
 *   which items changed last, which is what a correction would correct.
 * - `discount` with no line: itself, also when no discount is listed, when the words tell of an offer
 *   that is not on the bill yet, and when no item is on the bill. Nothing while the discounts are
 *   incomplete. That the store's offers cannot be checked is no fact of the bill.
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
 * Each fact once, in the order it comes first. One that some of the words say counts as said, also
 * when others only rest on it (`Question.unnamed`).
 */
export function onceEach(stated: readonly Question[]): readonly Question[] {
  const same =
    (one: Question) =>
    (other: Question): boolean =>
      other.field === one.field && other.lineId === one.lineId;
  return stated.flatMap((one, at) =>
    stated.findIndex(same(one)) === at
      ? [stated.filter(same(one)).find(({ unnamed }) => unnamed !== true) ?? one]
      : [],
  );
}

/**
 * The single facts that the answer to an open question states, for words that the answer template
 * (`openAnswer` in `templates/query`) gave from this view, this question and this `from`. The words
 * and their facts are made together (`templates/query/open.ts`), and each fact is one that
 * `statedFrom` would state too. Each is named once, in the order it is said:
 * - a list names the facts of the entries that were said, not of those still to come;
 * - a count, a sum or a comparison over lines names the values of every line it was worked out from,
 *   and marks those that its words do not say (`Question.unnamed`): when one of them changes, its own
 *   answer is the correction. An item scanned afterwards changes such a count too, and no fact here
 *   shows it, as with `repeats`;
 * - that some of an item was taken off names the quantity the item has now;
 * - what the total would be is never named, nor what the store's list has of an item, as the bill
 *   cannot make either false. The current total said beside it is named.
 * Nothing for the status of a request, which needs the request: `statedByStatus` has it. Nothing from
 * a view that is not available.
 */
export function statedByOpen(
  view: BasketView,
  question: OpenQuestion,
  from = 0,
): readonly Question[] {
  if (!view.available) return NONE;
  try {
    const { pieces } = openPieces(view, question, from);
    return onceEach(statedFrom(view, ...pieces.flatMap(({ states }) => states)));
  } catch {
    // The template then gives words that hold no fact.
    return NONE;
  }
}

/**
 * What words state that say how a line stands with its price: the line price, or the quantity alone
 * while the price cannot be given and once the line is off the bill.
 */
function statedWithPrice(view: BasketFacts, lineId: LineId): readonly Question[] {
  const priced = statedFrom(view, { field: 'linePrice', lineId });
  return priced.length > 0 ? priced : statedFrom(view, { field: 'quantity', lineId });
}

/**
 * What the status of an addition states. Once it is verified: the line that the register showed of
 * the item, and the total, also after a scan by the cashier's own hand. Closed because the bill
 * showed another number of it: the line that the item has now, and no total. Otherwise nothing.
 */
function statedByAddition(request: AddItemRequest, view: BasketFacts): readonly Question[] {
  if (request.status === 'STALE') {
    // Words that cannot name the item say nothing of its line either.
    const item = requestedItem(request, view);
    const line = item === null ? null : lineOfItem(view, item);
    return line === null ? NONE : statedWithPrice(view, line.lineId);
  }
  const lineId = request.observed?.activeLine?.lineId;
  const line = lineId === undefined ? undefined : lineIn(view, lineId);
  if (request.status !== 'VERIFIED' || line === undefined) return NONE;
  // Taken off the bill and scanned again as another line: that is said, with the quantity now.
  const again = line.quantity === 0 && lineOnBill(view, line) !== undefined;
  const said = again
    ? statedFrom(view, { field: 'quantity', lineId: line.lineId })
    : statedWithPrice(view, line.lineId);
  return said.length === 0 && !again ? NONE : [...said, ...statedFrom(view, TOTAL)];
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
 * which the words leave out. None for a topic alone, which has no line. An addition states the price
 * of the line that came with it, which stands for the quantity and the discount too, with the total
 * whether the cashier approved it or scanned it by hand; closed because of another number, the price
 * of the line the item has now.
 */
export function statedByStatus(request: Request | null, view: BasketView): readonly Question[] {
  if (request === null || !view.available) return NONE;
  if (isAddition(request)) return statedByAddition(request, view);
  if (!isLineBound(request)) return NONE;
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
