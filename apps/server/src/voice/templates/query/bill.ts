/*
 * The words for one line of the bill and for the bill as a whole: the answer to a question about one
 * fact (`answerTo`), and the parts that the answers to open questions (`open.ts`) share with it. The
 * rules at the head of `index.ts` hold for them.
 */
import type { LineId } from '@hear-my-cart/contracts';
import { isPaise } from '@hear-my-cart/domain/money';

import {
  MAX_LATEST_CHANGES,
  type BasketFacts,
  type BasketView,
  type FactsUnavailableReason,
  type LineChangeFacts,
  type LineFacts,
  type Question,
} from '../../../services/facade.js';
import { offerOn, sameItem, type LineOffer } from './offers.js';
import {
  DISCOUNTS_INCOMPLETE,
  PRICES_INCOMPLETE,
  QUERY_FALLBACK,
  becauseOf,
  capitalized,
  countInWords,
  moneyInWords,
  nameOf,
  onRegister,
  sizeOf,
  startOf,
  unitsOf,
} from './words.js';

type Field = Question['field'];

/* ------------------------------------------------------------------------------------------ *
 * Pieces
 * ------------------------------------------------------------------------------------------ */

/** A sentence that is said once for the pieces said together, however many of them need it. */
type Ending = 'askForOffer' | 'offersUnknown';

/** One or more whole sentences, with what they state of the bill. */
export interface Piece {
  readonly text: string;
  /** The questions about one fact whose answers the words give (`voice/session/facts`). */
  readonly states: readonly Question[];
  readonly endings?: readonly Ending[];
  /**
   * True for a sentence that says what the caller can ask the cashier for. It is said only while the
   * call would take a request up (`textOf`).
   */
  readonly invites?: true;
  /**
   * Set on the sentences that close an answer about what the total would be: that the bill has not
   * changed, and the current total. Several such answers in one line share them (`open.ts`).
   */
  readonly closes?: 'unchanged' | 'total';
}

/** Words that state nothing of the bill that a later change could make false. */
export function plain(text: string): Piece {
  return { text, states: [] };
}

/**
 * These pieces with what they need said once: that the cashier can be asked for an offer right after
 * the last offer told, so that "it" is that offer, and that offers are not known after all of them.
 */
export function withEndings(view: BasketFacts, pieces: readonly Piece[]): readonly Piece[] {
  const needs = (ending: Ending) => (piece: Piece) => piece.endings?.includes(ending) === true;
  const offers = pieces.filter(needs('askForOffer')).length;
  const lastOffer = pieces.findLastIndex(needs('askForOffer'));
  const ask: Piece = {
    ...plain(`You can ask the cashier for ${offers === 1 ? 'it' : 'them'}.`),
    invites: true,
  };
  const said = pieces.flatMap((piece, at) =>
    // On a closed checkout there is nothing left to ask for.
    at === lastOffer && view.state !== 'CLOSED' ? [piece, ask] : [piece],
  );
  if (!pieces.some(needs('offersUnknown'))) return said;
  return [...said, plain(offers === 0 ? OFFERS_UNKNOWN : OTHER_OFFERS_UNKNOWN)];
}

/**
 * The words of these pieces. With `mayAsk` false, as while a request of the caller is open, they do
 * not say that the caller can ask the cashier for something, since the call would refuse it.
 */
export function textOf(pieces: readonly Piece[], mayAsk = true): string {
  return pieces
    .filter(({ invites }) => mayAsk || invites !== true)
    .map(({ text }) => text)
    .join(' ');
}

/** That the store's offers are not known. Never said as none. */
export const OFFERS_UNKNOWN = "The store's offers cannot be checked right now.";
const OTHER_OFFERS_UNKNOWN = "The store's other offers cannot be checked right now.";

/* ------------------------------------------------------------------------------------------ *
 * Unavailable facts
 * ------------------------------------------------------------------------------------------ */

/** What a question asks about, as the subject of a sentence. */
function subjectOf(field: Field | 'bill'): {
  readonly text: string;
  readonly verb: 'is' | 'are';
} {
  switch (field) {
    case 'quantity':
      return { text: 'The quantity', verb: 'is' };
    case 'size':
      return { text: 'The size', verb: 'is' };
    case 'unitPrice':
      return { text: 'The unit price', verb: 'is' };
    case 'linePrice':
      return { text: 'The line price', verb: 'is' };
    case 'total':
      return { text: 'The total', verb: 'is' };
    case 'discount':
      return { text: 'Discount information', verb: 'is' };
    case 'repeats':
      return { text: 'Item quantities', verb: 'are' };
    case 'changes':
      return { text: 'The latest changes', verb: 'are' };
    default:
      return { text: 'Bill details', verb: 'are' };
  }
}

/** Why the answer to a question cannot be given now; `bill` for one about more than a single fact. */
export function unavailableAnswer(field: Field | 'bill', reason: FactsUnavailableReason): string {
  const subject = subjectOf(field);
  return `${subject.text} ${subject.verb} unavailable right now, because ${becauseOf(reason)}.`;
}

/* ------------------------------------------------------------------------------------------ *
 * One line
 * ------------------------------------------------------------------------------------------ */

type LineTarget =
  | { readonly kind: 'onBill'; readonly line: LineFacts }
  /** The line was removed and its item scanned again: `line` is the item's line on the bill. */
  | { readonly kind: 'addedAgain'; readonly removed: LineFacts; readonly line: LineFacts }
  | { readonly kind: 'removed'; readonly line: LineFacts }
  | { readonly kind: 'unknown' };

/**
 * Where the line asked about stands in the view now. A line whose quantity cannot be told is on the
 * bill: unknown is never zero.
 */
export function targetOf(view: BasketFacts, lineId: LineId): LineTarget {
  const listed = view.lines.find((line) => line.lineId === lineId);
  if (listed !== undefined && listed.quantity !== 0) return { kind: 'onBill', line: listed };
  const removed = listed ?? view.removed.find((line) => line.lineId === lineId);
  if (removed === undefined) return { kind: 'unknown' };
  const again = view.lines.find(
    (line) =>
      line.quantity > 0 && line.lineId !== removed.lineId && sameItem(line.item, removed.item),
  );
  return again === undefined
    ? { kind: 'removed', line: removed }
    : { kind: 'addedAgain', removed, line: again };
}

/**
 * "Instant coffee. Two packets are on the register." Without the name when the sentence before
 * has just said it.
 */
export function quantityAnswer(line: LineFacts, named = true): string {
  const sentence = onRegister(line.item, line.quantity);
  if (sentence === null) return `The quantity of ${nameOf(line.item)} is unavailable right now.`;
  return named ? `${startOf(line.item)}. ${sentence}` : sentence;
}

export function sizeAnswer({ item }: Pick<LineFacts, 'item'>): string {
  return `${startOf(item)} comes in ${sizeOf(item)}.`;
}

/** The price of one unit, saying so; null when it cannot be given. */
export function unitPriceSentence(view: BasketFacts, line: LineFacts): string | null {
  if (!view.pricesComplete) return null;
  const amount = moneyInWords(line.unitPricePaise);
  if (amount === null) return null;
  return `The unit price of ${nameOf(line.item)} is ${amount}, for one ${line.item.unit}.`;
}

export function unitPriceAnswer(view: BasketFacts, line: LineFacts): string {
  const name = nameOf(line.item);
  if (!view.pricesComplete) {
    return `The unit price of ${name} is unavailable, because ${PRICES_INCOMPLETE}.`;
  }
  return unitPriceSentence(view, line) ?? `The unit price of ${name} is unavailable right now.`;
}

/** What a line price is made of, in words; null when one of its parts cannot be given. */
export function linePriceParts(
  view: BasketFacts,
  line: LineFacts,
): { readonly amount: string; readonly units: string; readonly after: string } | null {
  if (!view.pricesComplete || !view.discountsComplete) return null;
  const amount = moneyInWords(line.linePricePaise);
  const units = unitsOf(line.item, line.quantity);
  const discount = line.discountPaise === 0 ? '' : moneyInWords(line.discountPaise);
  if (amount === null || units === null || discount === null) return null;
  return { amount, units, after: discount === '' ? '' : `, after a discount of ${discount}` };
}

export function linePriceAnswer(view: BasketFacts, line: LineFacts): string {
  const name = nameOf(line.item);
  if (!view.pricesComplete) {
    return `The line price of ${name} is unavailable, because ${PRICES_INCOMPLETE}.`;
  }
  if (!view.discountsComplete) {
    return `The line price of ${name} is unavailable, because ${DISCOUNTS_INCOMPLETE}.`;
  }
  const parts = linePriceParts(view, line);
  if (parts === null) return `The line price of ${name} is unavailable right now.`;
  return `The line price of ${name} is ${parts.amount}, for ${parts.units}${parts.after}.`;
}

/**
 * The discount on one line, or the store's offer that is not on it yet, each named as what it is.
 * That no discount is listed is said only when the store has no offer for the item either.
 */
export function discountPiece(view: BasketFacts, line: LineFacts): Piece {
  const name = nameOf(line.item);
  if (!view.discountsComplete) {
    return plain(`The discount on ${name} is unavailable, because ${DISCOUNTS_INCOMPLETE}.`);
  }
  const states: readonly Question[] = [{ field: 'discount', lineId: line.lineId }];
  if (line.discountPaise !== 0) {
    const amount = moneyInWords(line.discountPaise);
    if (amount === null) return plain(`Discount information for ${name} is unavailable right now.`);
    return { text: `${startOf(line.item)} has a discount of ${amount}.`, states };
  }
  const offer = offerOn(view, line);
  const fullPrice = `${startOf(line.item)} is at its full price on your bill.`;
  switch (offer.kind) {
    case 'waiting': {
      const where = view.state === 'CLOSED' ? 'on your bill' : 'on your bill yet';
      const amount = moneyInWords(offer.paise) ?? '';
      return {
        text: `${startOf(line.item)} has an offer of ${amount} off, which is not ${where}.`,
        states,
        endings: ['askForOffer'],
      };
    }
    case 'blocked':
      return { text: `${fullPrice} The store's offer for it cannot be applied.`, states };
    case 'unknown':
      return { text: fullPrice, states, endings: ['offersUnknown'] };
    default:
      return { text: `No item discount is listed for ${name}.`, states };
  }
}

/** The answer about one line on the bill, without the name when the sentence before has said it. */
function lineAnswer(
  view: BasketFacts,
  line: LineFacts,
  field: Field,
  mayAsk: boolean,
  named = true,
): string {
  switch (field) {
    case 'quantity':
      return quantityAnswer(line, named);
    case 'size':
      return sizeAnswer(line);
    case 'unitPrice':
      return unitPriceAnswer(view, line);
    case 'linePrice':
      return linePriceAnswer(view, line);
    case 'discount':
      return textOf(withEndings(view, [discountPiece(view, line)]), mayAsk);
    default:
      return QUERY_FALLBACK;
  }
}

/** "Instant coffee was removed and added again.", then the answer about the item's line now. */
export function addedAgainAnswer(
  view: BasketFacts,
  target: Extract<LineTarget, { kind: 'addedAgain' }>,
  field: Field,
  mayAsk = true,
): string {
  const removed = `${startOf(target.removed.item)} was removed and added again.`;
  return `${removed} ${lineAnswer(view, target.line, field, mayAsk, false)}`;
}

function aboutLine(view: BasketFacts, lineId: LineId, field: Field, mayAsk: boolean): string {
  const target = targetOf(view, lineId);
  switch (target.kind) {
    case 'onBill':
      return lineAnswer(view, target.line, field, mayAsk);
    case 'addedAgain':
      return addedAgainAnswer(view, target, field, mayAsk);
    case 'removed':
      return `${startOf(target.line.item)} is no longer on the bill.`;
    case 'unknown':
      return 'The item you asked about is not on the bill.';
  }
}

/* ------------------------------------------------------------------------------------------ *
 * The whole bill
 * ------------------------------------------------------------------------------------------ */

/** Said of a bill with nothing on it, whichever question about its items was asked. */
export const NO_ITEMS = 'No items are on the bill.';

/** The lines on the bill. One whose quantity cannot be told is still there. */
export function linesOnBill({ lines }: BasketFacts): readonly LineFacts[] {
  return lines.filter(({ quantity }) => quantity !== 0);
}

/** "Your current total is …"; null when the total cannot be given. */
export function totalSentence(view: BasketFacts): string | null {
  if (!view.pricesComplete || !view.discountsComplete) return null;
  const amount = moneyInWords(view.totalPaise);
  return amount === null ? null : `Your current total is ${amount}.`;
}

export function totalAnswer(view: BasketFacts): string {
  if (!view.pricesComplete) return `The total is unavailable, because ${PRICES_INCOMPLETE}.`;
  if (!view.discountsComplete) {
    return `The total is unavailable, because ${DISCOUNTS_INCOMPLETE}.`;
  }
  const total = totalSentence(view);
  if (total === null) return 'The total is unavailable right now.';
  return view.lines.length === 0 ? `${NO_ITEMS} ${total}` : total;
}

export function repeatsAnswer(view: BasketFacts): string {
  if (view.lines.length === 0) return NO_ITEMS;
  if (view.lines.some((line) => countInWords(line.quantity) === null)) {
    return 'Item quantities are unavailable right now.';
  }
  const repeated = view.lines.filter((line) => line.quantity > 1);
  if (repeated.length === 0) return 'Every item on the bill has a quantity of one.';
  return repeated.map((line) => quantityAnswer(line)).join(' ');
}

/**
 * Every discount on the bill, then every offer of the store for an item on it that is not applied
 * yet. That there is no discount is said only when there is neither, and both are known.
 */
export function discountPieces(view: BasketFacts): readonly Piece[] {
  if (!view.discountsComplete) {
    return [plain(`Discounts are unavailable, because ${DISCOUNTS_INCOMPLETE}.`)];
  }
  const lines = linesOnBill(view);
  if (lines.length === 0) return [{ text: NO_ITEMS, states: [{ field: 'repeats' }] }];
  if (!lines.every(({ discountPaise }) => isPaise(discountPaise))) {
    return [plain('Discount information is unavailable right now.')];
  }
  const offered = (line: LineFacts, ...kinds: readonly LineOffer['kind'][]): boolean =>
    line.discountPaise === 0 && kinds.includes(offerOn(view, line).kind);
  const told = [
    ...lines.filter(({ discountPaise }) => discountPaise !== 0),
    ...lines.filter((line) => offered(line, 'waiting', 'blocked')),
  ].map((line) => discountPiece(view, line));
  if (lines.some((line) => offerOn(view, line).kind === 'unknown')) {
    const last = told.at(-1) ?? fullPricePiece(view);
    const endings = [...(last.endings ?? []), 'offersUnknown' as const];
    return [...told.slice(0, -1), { ...last, endings }];
  }
  return told.length > 0
    ? told
    : [{ text: 'No item discount is listed on your bill.', states: [{ field: 'discount' }] }];
}

/** That no line has a discount. It is said of every line, so a discount on any makes it false. */
export function fullPricePiece(view: BasketFacts): Piece {
  return {
    text: 'Every item on your bill is at its full price now.',
    states: linesOnBill(view).map(({ lineId }) => ({ field: 'discount', lineId })),
  };
}

/** What a discount change left on the line; null when discounts cannot be spoken. */
export function discountNow(view: BasketFacts, line: LineFacts): string | null {
  if (!view.discountsComplete) return null;
  const name = startOf(line.item);
  if (line.discountPaise === 0) return `${name} no longer has a discount.`;
  const amount = moneyInWords(line.discountPaise);
  return amount === null ? null : `${name} now has a discount of ${amount}.`;
}

/** "Instant coffee changed from two packets to one packet." */
const quantityChanged = ({ item }: LineFacts, from: string, to: string): string =>
  `${startOf(item)} changed from ${from} to ${to}.`;

/** One register write, told from the line before and after it. */
function changeSentence(view: BasketFacts, change: LineChangeFacts): string {
  const { before, after } = change;
  const name = startOf(after.item);
  const updated = `${name} was updated.`;
  if (before === null) {
    // A line added and removed again while updates were missed is listed once, by its net change.
    if (after.quantity === 0) return `${name} was added and then removed from the bill.`;
    const units = unitsOf(after.item, after.quantity);
    if (units === null) return `${name} was added.`;
    const verb = after.quantity === 1 ? 'was' : 'were';
    return `${capitalized(units)} of ${nameOf(after.item)} ${verb} added.`;
  }
  if (after.quantity === 0 && before.quantity !== 0) return `${name} was removed from the bill.`;
  const discountChanged = before.discountPaise !== after.discountPaise;
  if (before.quantity !== after.quantity) {
    const from = unitsOf(after.item, before.quantity);
    const to = unitsOf(after.item, after.quantity);
    const sentence = from === null || to === null ? updated : quantityChanged(after, from, to);
    const discount = discountChanged ? discountNow(view, after) : null;
    return discount === null ? sentence : `${sentence} ${discount}`;
  }
  if (discountChanged) return discountNow(view, after) ?? updated;
  return updated;
}

export function changesAnswer(view: BasketFacts): string {
  const latest = view.changes.slice(-MAX_LATEST_CHANGES);
  if (latest.length === 0) return 'No item on the bill has changed since you connected.';
  const intro =
    latest.length === 1
      ? 'Here is the latest change.'
      : 'Here are the latest changes, oldest first.';
  return [intro, ...latest.map((change) => changeSentence(view, change))].join(' ');
}

/**
 * The quantity of a line that went down since the call was linked and is still lower, as the latest
 * changes tell a quantity; null when none of the changes the call holds took anything off it, or what
 * they took off is back. It is told from the highest quantity it was lowered from to the one it has
 * now, in one sentence, so that several writes to the line are not told as if each still stood.
 */
export function reducedSentence(view: BasketFacts, line: LineFacts): string | null {
  const from = view.changes
    .filter(({ after }) => after.lineId === line.lineId)
    .flatMap(({ before, after }) =>
      before !== null && before.quantity > after.quantity && before.quantity > line.quantity
        ? [before.quantity]
        : [],
    );
  const before = unitsOf(line.item, Math.max(...from));
  const now = unitsOf(line.item, line.quantity);
  return before === null || now === null || line.quantity === 0
    ? null
    : quantityChanged(line, before, now);
}

/** The answer to a question about one fact. `mayAsk` is as for `textOf`. */
export function answerTo(view: BasketView, question: Question, mayAsk = true): string {
  const { field, lineId } = question;
  if (!view.available) return unavailableAnswer(field, view.reason);
  switch (field) {
    case 'total':
      return totalAnswer(view);
    case 'repeats':
      return repeatsAnswer(view);
    case 'changes':
      return changesAnswer(view);
    case 'discount':
      return lineId === undefined
        ? textOf(withEndings(view, discountPieces(view)), mayAsk)
        : aboutLine(view, lineId, field, mayAsk);
    case 'quantity':
    case 'size':
    case 'unitPrice':
    case 'linePrice':
      return lineId === undefined
        ? 'Please say which item you mean.'
        : aboutLine(view, lineId, field, mayAsk);
    default:
      return QUERY_FALLBACK;
  }
}
