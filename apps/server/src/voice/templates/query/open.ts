/*
 * The words for open questions about the bill: about several items or several facts, over lists,
 * counts, sums and comparisons, about the store's other items, and what the total would be. The
 * rules at the head of `index.ts` hold for them.
 *
 * An answer is made of pieces, and each says which single facts of the bill its words state. The
 * record of spoken facts takes them from here (`statedByOpen`), so words and facts cannot part.
 * What a piece names there:
 * - a value that is said: the fact whose answer it is;
 * - a count, a sum or a comparison over lines: the values it is worked out from, those of the lines
 *   that did not win a comparison included, as a change of any of them can make it false. The values
 *   that it does not say are marked so (`Question.unnamed`);
 * - that an item was taken off the bill, or that some of it was: its quantity, as that is what a
 *   correction would correct.
 * Nothing is named for what no question about one fact asks: the store's prices and offers, that an
 * item is not on the bill, and what the total would be.
 */
import { wouldBeTotal, type WouldBeChange } from '@hear-my-cart/domain/basket';
import { sumPaise, toPaise, toQuantity, type Paise } from '@hear-my-cart/domain/money';

import {
  MAX_LATEST_CHANGES,
  type BasketFacts,
  type FactsUnavailableReason,
  type ItemKey,
  type LineFacts,
  type OpenQuestion,
  type Question,
  type SpokenItem,
  type StoreItemFacts,
} from '../../../services/facade.js';
import {
  NO_ITEMS,
  OFFERS_UNKNOWN,
  changesAnswer,
  discountPiece,
  discountPieces,
  fullPricePiece,
  linePriceAnswer,
  linePriceParts,
  linesOnBill,
  plain,
  quantityAnswer,
  reducedSentence,
  repeatsAnswer,
  sizeAnswer,
  textOf,
  totalAnswer,
  unavailableAnswer,
  unitPriceAnswer,
  withEndings,
  type Piece,
} from './bill.js';
import { offerOf, offerOn, sameItem, storeFactsOf } from './offers.js';
import {
  DISCOUNTS_INCOMPLETE,
  LISTED_AT_ONCE,
  PRICES_INCOMPLETE,
  capitalized,
  cappedList,
  countInWords,
  listed,
  moneyInWords,
  nameOf,
  namesOf,
  sizeOf,
  startOf,
  sumInWords,
  unitsOf,
} from './words.js';

type Ask = OpenQuestion['ask'];
type Scope = OpenQuestion['of'];

/** The pieces of an answer, and where its list goes on; null when nothing is left. */
export interface OpenPieces {
  readonly pieces: readonly Piece[];
  readonly next: number | null;
}

/** Words that list something, and where the list goes on; null when nothing is left. */
export interface ListedWords {
  readonly text: string;
  readonly next: number | null;
}

/** An item a question is about, with where it stands. */
type Subject =
  | {
      readonly kind: 'onBill';
      readonly line: LineFacts;
      /** It is on the bill again after it was removed, and the question is about removed items. */
      readonly again: boolean;
    }
  | {
      readonly kind: 'offBill';
      readonly item: SpokenItem;
      /** The line it had, when it was on this bill. */
      readonly removed: LineFacts | null;
      /** What the store's list says of it; null when that cannot be told. */
      readonly store: StoreItemFacts | null;
    };
type OffBill = Extract<Subject, { readonly kind: 'offBill' }>;

const CANNOT_FIND = "I can't find that item on your bill or in the store's list.";
const CANNOT_FIND_ONE = "I can't find one of those items on your bill or in the store's list.";
/** The words of the question do not say which item it is about, so nothing was looked for. */
const WHICH_ITEM = "I'm not sure which item you mean. Please ask about it by name.";
const CANNOT_WORK_OUT = "I can't work that out right now.";
const OUT_OF_RANGE = 'A quantity must be from zero to ninety-nine.';
const CHECKOUT_CLOSED = 'The checkout is closed, so the bill cannot change now.';
const NOT_CHANGED: Piece = { ...plain('The bill has not changed.'), closes: 'unchanged' };
const EACH_ON_ITS_OWN = plain('Each of these is worked out on its own.');

export const about = (field: Question['field'], line: LineFacts): readonly Question[] => [
  { field, lineId: line.lineId },
];
/** A fact that the words rest on without saying it. */
const unsaid = (fact: Question): Question => ({ ...fact, unnamed: true });
/** What a count, a sum or a comparison does not tell of these lines, and is worked out from. */
const restingOn = (field: Question['field'], lines: readonly LineFacts[]): readonly Question[] =>
  lines.flatMap((line) => about(field, line)).map(unsaid);

export const totalPiece = (view: BasketFacts): Piece => ({
  text: totalAnswer(view),
  states: [{ field: 'total' }],
});

const whole = (...pieces: readonly Piece[]): OpenPieces => ({ pieces, next: null });

/** A list: six entries from the one asked for, what comes before the first and after the last. */
function paged(
  view: BasketFacts,
  from: number,
  entries: readonly Piece[],
  { intro, outro }: { readonly intro?: Piece | null; readonly outro?: Piece | null } = {},
): OpenPieces {
  const start = Number.isInteger(from) && from > 0 ? from : 0;
  const end = start + LISTED_AT_ONCE;
  const next = end < entries.length ? end : null;
  const pieces = [
    ...(start === 0 && intro != null ? [intro] : []),
    ...withEndings(view, entries.slice(start, end)),
    ...(next === null && outro != null ? [outro] : []),
  ];
  // The bill can have become shorter since the entries before were said.
  return pieces.length === 0 ? whole(plain('That was the end of the list.')) : { pieces, next };
}

/* ------------------------------------------------------------------------------------------ *
 * The phrase for one line, and the whole bill
 * ------------------------------------------------------------------------------------------ */

export function linePiece(view: BasketFacts, line: LineFacts): Piece {
  const name = startOf(line.item);
  if (line.quantity === 0) return removedPiece(line);
  const units = unitsOf(line.item, line.quantity);
  if (units === null) return plain(`${name}, quantity and price unavailable.`);
  const price = linePriceParts(view, line);
  return price === null
    ? { text: `${name}, ${units}, price unavailable.`, states: about('quantity', line) }
    : {
        text: `${name}, ${units}, ${price.amount}${price.after}.`,
        states: about('linePrice', line),
      };
}

/** The bill read out: every line by its phrase, and the total after the last. */
function billPieces(view: BasketFacts, from: number): OpenPieces {
  const entries = linesOnBill(view).map((line) => linePiece(view, line));
  return paged(view, from, entries, { outro: totalPiece(view) });
}

/** "Instant coffee, two packets, four hundred eighty rupees." With the discount when there is one. */
export function lineWords(view: BasketFacts, line: LineFacts): string {
  return linePiece(view, line).text;
}

/** Every line on the bill by `lineWords`, six at once, and after the last the total. */
export function billWords(view: BasketFacts, from = 0): ListedWords {
  const { pieces, next } = billPieces(view, from);
  return { text: textOf(pieces), next };
}

/* ------------------------------------------------------------------------------------------ *
 * Which items
 * ------------------------------------------------------------------------------------------ */

const isLine = (subject: Subject): subject is Extract<Subject, { readonly kind: 'onBill' }> =>
  subject.kind === 'onBill';
export const isOff = (subject: Subject): subject is OffBill => subject.kind === 'offBill';

const linesOf = (subjects: readonly Subject[]): readonly LineFacts[] =>
  subjects.filter(isLine).map(({ line }) => line);
const itemOf = (subject: Subject): SpokenItem =>
  subject.kind === 'onBill' ? subject.line.item : subject.item;

const onBill = (line: LineFacts): Subject => ({ kind: 'onBill', line, again: false });

const linesRemoved = ({ lines, removed }: BasketFacts): readonly LineFacts[] => [
  ...removed,
  ...lines.filter(({ quantity }) => quantity === 0),
];

/** Each item once, in the order of the first. */
function once<T extends ItemKey>(items: readonly T[]): readonly T[] {
  return items.filter((item, at) => items.findIndex((other) => sameItem(other, item)) === at);
}

/** The item by its key, wherever it is; none when neither the bill nor the store's list has it. */
function subjectsNamed(view: BasketFacts, key: ItemKey): readonly Subject[] {
  const lines = linesOnBill(view).filter(({ item }) => sameItem(item, key));
  if (lines.length > 0) return lines.map(onBill);
  const removed = linesRemoved(view).findLast(({ item }) => sameItem(item, key)) ?? null;
  const store = storeFactsOf(view, key);
  const item =
    removed?.item ?? store?.item ?? view.catalog.find((candidate) => sameItem(candidate, key));
  return item === undefined ? [] : [{ kind: 'offBill', item, removed, store }];
}

export function subjectsOf(view: BasketFacts, { of, items }: OpenQuestion): readonly Subject[] {
  const lines = linesOnBill(view);
  switch (of) {
    case 'named':
      return once(items).flatMap((key) => subjectsNamed(view, key));
    case 'all':
      return lines.map(onBill);
    case 'discounted':
      return lines.filter(({ discountPaise }) => discountPaise !== 0).map(onBill);
    case 'offered':
      return lines.filter((line) => offerOn(view, line).kind === 'waiting').map(onBill);
    case 'several':
      return lines.filter(({ quantity }) => quantity > 1).map(onBill);
    case 'removed':
      return once(linesRemoved(view).map(({ item }) => item))
        .flatMap((item) => subjectsNamed(view, item))
        .map((subject) => (isLine(subject) ? { ...subject, again: true } : subject));
    case 'store':
      return view.catalog
        .filter((item) => !lines.some((line) => sameItem(line.item, item)))
        .map((item) => ({
          kind: 'offBill',
          item,
          removed: null,
          store: storeFactsOf(view, item),
        }));
    default:
      return [];
  }
}

/**
 * The lines still on the bill that some was taken off of since the call was linked, each with what it
 * went down from (`reducedSentence`). A caller who asks what was taken off means these too.
 */
function reductions(view: BasketFacts): readonly Piece[] {
  return linesOnBill(view).flatMap((line) => {
    const text = reducedSentence(view, line);
    return text === null ? [] : [{ text, states: about('quantity', line) }];
  });
}

const ALL_BACK = plain('What was taken off your bill is back on it.');
const LATEST_ONLY = plain(
  `I can tell only the latest ${countInWords(MAX_LATEST_CHANGES) ?? ''} changes.`,
);

/**
 * True when some of a line that is on the bill may have been taken off since the call was linked
 * without the view showing it. A line starts at version one, and each write to it adds one, so its
 * versions tell what is not shown: a change over more than one version, which a snapshot gives for
 * all the writes the call missed; and, once the view holds as many changes as it keeps, a line that
 * was past version one at the first change the view has of it, or now when it has none.
 */
function changesMayBeMissing(view: BasketFacts): boolean {
  const { changes } = view;
  const oldestDropped = changes.length >= MAX_LATEST_CHANGES;
  return linesOnBill(view).some(({ lineId, version }) => {
    const own = changes.filter(({ after }) => after.lineId === lineId);
    const [first] = own;
    const known = first === undefined ? version : (first.before?.version ?? 0);
    return (
      (oldestDropped && known > 1) ||
      own.some(({ before, after }) => after.version - (before?.version ?? 0) > 1)
    );
  });
}

/** The changes held that took some of a line off, each with whether that is back on the bill. */
const takenOff = (view: BasketFacts): readonly { readonly back: boolean }[] =>
  view.changes.flatMap(({ before, after }) => {
    if (before === null || before.quantity <= after.quantity) return [];
    const line = linesOnBill(view).find(({ lineId }) => lineId === after.lineId);
    return [{ back: line !== undefined && line.quantity >= before.quantity }];
  });

/** What is told of the reductions, and that older ones cannot be told when there may be some. */
const reductionsKnown = (view: BasketFacts): readonly Piece[] => [
  ...reductions(view),
  ...(changesMayBeMissing(view) ? [LATEST_ONLY] : []),
];

/** Why none of the items on the bill is meant, or what is known of them all the same. */
function noneMeant(view: BasketFacts, of: Scope, from: number): OpenPieces {
  if (of === 'named') return whole(plain(CANNOT_FIND));
  if (of === 'removed') {
    const known = reductionsKnown(view);
    if (reductions(view).length > 0) return whole(...known);
    // That no item is gone is certain. That none has fewer units, and that all that was taken off is
    // back, is so only with every change known, and nothing is known of a quantity that went down
    // before the call was linked.
    const taken = takenOff(view);
    if (known.length === 0 && taken.length > 0 && taken.every(({ back }) => back)) {
      return whole(ALL_BACK);
    }
    const which = known.length > 0 || taken.length > 0 ? 'completely' : 'since you connected';
    return whole(plain(`No item was taken off your bill ${which}.`), ...known);
  }
  if (of === 'store') return whole(plain("Every item in the store's list is on your bill."));
  if (linesOnBill(view).length === 0) {
    return whole({ text: NO_ITEMS, states: [{ field: 'repeats' }] });
  }
  if (of === 'discounted') return paged(view, from, discountPieces(view));
  if (of === 'offered') return offersOnBill(view, from);
  return whole({ text: repeatsAnswer(view), states: [{ field: 'repeats' }] });
}

/** What the items of a scope have in common, as it is said before a comparison of them. */
function amongWords(of: Scope): string {
  switch (of) {
    case 'discounted':
      return 'Of the items with a discount, ';
    case 'offered':
      return 'Of the items with an offer that is not on your bill yet, ';
    case 'several':
      return 'Of the items you have more than one of, ';
    case 'store':
      return "Of the store's items that are not on your bill, ";
    default:
      return 'Of these items, ';
  }
}

/* ------------------------------------------------------------------------------------------ *
 * Items that are not on the bill
 * ------------------------------------------------------------------------------------------ */

function removedPiece(line: LineFacts): Piece {
  return {
    text: `${startOf(line.item)} was taken off your bill.`,
    states: about('quantity', line),
  };
}

/** That the item is not on the bill, which is said before anything the store's list has of it. */
export function notOnBill({ item, removed }: OffBill): Piece {
  return removed === null ? plain(`${startOf(item)} is not on your bill.`) : removedPiece(removed);
}

/** ", before an offer of forty rupees off"; nothing when there is none or it is not known. */
function offerBeside(view: BasketFacts, store: StoreItemFacts | null): string {
  const offer = view.discountsComplete ? offerOf(store) : null;
  const amount = offer == null ? null : moneyInWords(offer);
  return amount === null ? '' : `, before an offer of ${amount} off`;
}

/** "two hundred sixty rupees for one packet"; null when the store's price cannot be given. */
function storePrice(view: BasketFacts, { item, store }: OffBill): string | null {
  const amount = view.pricesComplete && store !== null ? moneyInWords(store.unitPricePaise) : null;
  return amount === null ? null : `${amount} for one ${item.unit}${offerBeside(view, store)}`;
}

function noStorePrice(view: BasketFacts): string {
  return view.pricesComplete
    ? "The store's price cannot be checked right now."
    : `The store's price is unavailable, because ${PRICES_INCOMPLETE}.`;
}

/** The store's offer for an item off the bill; null when it is not known. */
function storeOffer(view: BasketFacts, { store }: OffBill): string | null {
  if (!view.discountsComplete) return `Offers are unavailable, because ${DISCOUNTS_INCOMPLETE}.`;
  const offer = offerOf(store);
  if (offer === undefined) return null;
  const amount = offer === null ? null : moneyInWords(offer);
  return amount === null
    ? 'The store has no offer for it.'
    : `The store has an offer of ${amount} off for it.`;
}

/** What the store's list has of an item off the bill, for what was asked; null for an unknown offer. */
function storeDetail(view: BasketFacts, ask: Ask, subject: OffBill): string | null {
  const price = storePrice(view, subject);
  switch (ask) {
    case 'size':
      return `It comes in ${sizeOf(subject.item)}.`;
    case 'discount':
    case 'offer':
      return storeOffer(view, subject);
    case 'unitPrice':
    case 'linePrice':
      return price === null ? noStorePrice(view) : `The store's price is ${price}.`;
    default:
      return price === null
        ? `The store has it in ${sizeOf(subject.item)}. ${noStorePrice(view)}`
        : `The store has it in ${sizeOf(subject.item)}, at ${price}.`;
  }
}

/** An item off the bill: that it is not on it, then what the store's list has. */
function offBillPiece(view: BasketFacts, ask: Ask, subject: OffBill): Piece {
  const lead = notOnBill(subject);
  // That it was taken off is the whole answer to whether it is there and how many.
  if (subject.removed !== null && ['quantity', 'onBill', 'line'].includes(ask)) return lead;
  const detail = storeDetail(view, ask, subject);
  return detail === null
    ? { ...lead, endings: ['offersUnknown'] }
    : { ...lead, text: `${lead.text} ${detail}` };
}

/** How many items the store has beside those on the bill: said before a list of them. */
function storeIntro(count: number): Piece {
  const words = sumInWords(count);
  return plain(
    count === 1
      ? 'The store also has one item that is not on your bill.'
      : `The store also has ${words ?? 'other'} items that are not on your bill.`,
  );
}

/** One entry in a list of the store's items that are not on the bill. */
function storeEntry(view: BasketFacts, ask: Ask, subject: OffBill): Piece {
  const { item } = subject;
  if (ask === 'size') return plain(sizeAnswer({ item }));
  const price = storePrice(view, subject) ?? 'price unavailable';
  const size = ask === 'unitPrice' || ask === 'linePrice' ? '' : `${sizeOf(item)}, `;
  return plain(`${startOf(item)}, ${size}${price}.`);
}

/** The store's items that are not on the bill: all of them, or those with an offer. */
function storeList(
  view: BasketFacts,
  ask: Ask,
  subjects: readonly Subject[],
  from: number,
): OpenPieces {
  const items = subjects.filter(isOff);
  if (ask !== 'discount' && ask !== 'offer') {
    const entries = items.map((subject) => storeEntry(view, ask, subject));
    return paged(view, from, entries, { intro: storeIntro(items.length) });
  }
  if (!view.discountsComplete) {
    return whole(plain(`Offers are unavailable, because ${DISCOUNTS_INCOMPLETE}.`));
  }
  if (items.some(({ store }) => offerOf(store) === undefined)) {
    return whole(plain(OFFERS_UNKNOWN));
  }
  const offered = items.filter(({ store }) => offerOf(store) !== null);
  if (offered.length === 0) {
    return whole(plain('The store has no offer for the items that are not on your bill.'));
  }
  return paged(
    view,
    from,
    offered.map((subject) => offBillPiece(view, ask, subject)),
  );
}

/* ------------------------------------------------------------------------------------------ *
 * One fact of each item
 * ------------------------------------------------------------------------------------------ */

/** The store's offer for a line: not on it yet, on it already, or none. */
function offerPiece(view: BasketFacts, line: LineFacts): Piece {
  const name = nameOf(line.item);
  if (!view.discountsComplete) {
    return plain(`The offer on ${name} is unavailable, because ${DISCOUNTS_INCOMPLETE}.`);
  }
  const offer = offerOn(view, line);
  if (offer.kind === 'none' && line.discountPaise === 0) {
    return plain(`The store has no offer for ${name}.`);
  }
  if (offer.kind === 'unknown') {
    return { ...discountPiece(view, line), endings: ['offersUnknown'] };
  }
  if (offer.kind !== 'applied' || offer.paise !== line.discountPaise) {
    return discountPiece(view, line);
  }
  const amount = moneyInWords(offer.paise) ?? '';
  return {
    text: `The offer on ${name} is already on your bill, as a discount of ${amount}.`,
    states: about('discount', line),
  };
}

/** Every offer of the store for an item on the bill, on it already or not. */
function offersOnBill(view: BasketFacts, from: number): OpenPieces {
  if (!view.discountsComplete) {
    return whole(plain(`Offers are unavailable, because ${DISCOUNTS_INCOMPLETE}.`));
  }
  const lines = linesOnBill(view);
  if (lines.some((line) => offerOn(view, line).kind === 'unknown')) {
    return paged(view, from, discountPieces(view));
  }
  const offered = lines.filter((line) => offerOn(view, line).kind !== 'none');
  return offered.length === 0
    ? whole(plain('The store has no offer for the items on your bill.'))
    : paged(
        view,
        from,
        offered.map((line) => offerPiece(view, line)),
      );
}

/** "Instant coffee, two packets." */
function quantityPiece(line: LineFacts): Piece {
  const units = unitsOf(line.item, line.quantity);
  return units === null
    ? plain(`${startOf(line.item)}, quantity unavailable.`)
    : { text: `${startOf(line.item)}, ${units}.`, states: about('quantity', line) };
}

/** A price in a list whose first words say which price it is. */
function listedPrice(view: BasketFacts, ask: 'unitPrice' | 'linePrice', line: LineFacts): Piece {
  const name = startOf(line.item);
  if (ask === 'unitPrice') {
    const amount = view.pricesComplete ? moneyInWords(line.unitPricePaise) : null;
    if (amount === null) return plain(`${name}, price unavailable.`);
    return { text: `${name}, ${amount} for one ${line.item.unit}.`, states: about(ask, line) };
  }
  const parts = linePriceParts(view, line);
  if (parts === null) return plain(`${name}, price unavailable.`);
  const text = `${name}, ${parts.amount} for ${parts.units}${parts.after}.`;
  return { text, states: about(ask, line) };
}

/** What was asked of one line on the bill. `among` is true when others are told with it. */
function onBillPiece(view: BasketFacts, ask: Ask, line: LineFacts, among: boolean): Piece {
  switch (ask) {
    case 'size':
      return { text: sizeAnswer(line), states: about('size', line) };
    case 'unitPrice':
      return among
        ? listedPrice(view, ask, line)
        : { text: unitPriceAnswer(view, line), states: about(ask, line) };
    case 'linePrice':
      return among
        ? listedPrice(view, ask, line)
        : { text: linePriceAnswer(view, line), states: about(ask, line) };
    case 'discount':
      return discountPiece(view, line);
    case 'offer':
      return offerPiece(view, line);
    case 'onBill': {
      const units = unitsOf(line.item, line.quantity);
      const name = startOf(line.item);
      return units === null
        ? plain(`${name} is on your bill. How many is unavailable right now.`)
        : { text: `${name} is on your bill, ${units}.`, states: about('quantity', line) };
    }
    case 'line':
      return linePiece(view, line);
    default:
      return quantityPiece(line);
  }
}

/** What was asked of one item, wherever it stands. */
function subjectPiece(view: BasketFacts, ask: Ask, subject: Subject, among: boolean): Piece {
  if (subject.kind === 'offBill') return offBillPiece(view, ask, subject);
  const { line, again } = subject;
  if (!again) return onBillPiece(view, ask, line, among);
  const told: Piece = ['quantity', 'onBill', 'line'].includes(ask)
    ? { text: quantityAnswer(line, false), states: about('quantity', line) }
    : onBillPiece(view, ask, line, among);
  return { ...told, text: `${startOf(line.item)} was removed and added again. ${told.text}` };
}

/** Why no price of a list can be given; null when they can. */
function pricesMissing(view: BasketFacts, ask: 'unitPrice' | 'linePrice'): Piece | null {
  const because = !view.pricesComplete
    ? PRICES_INCOMPLETE
    : ask === 'linePrice' && !view.discountsComplete
      ? DISCOUNTS_INCOMPLETE
      : null;
  if (because === null) return null;
  const which = ask === 'unitPrice' ? 'unit prices' : 'line prices';
  return plain(`The ${which} are unavailable, because ${because}.`);
}

/** One fact of each of these items, in the order they stand on the bill or were named. */
function eachItem(
  view: BasketFacts,
  { ask, of }: OpenQuestion,
  subjects: readonly Subject[],
  from: number,
): OpenPieces {
  const [only, ...others] = subjects;
  if (only !== undefined && others.length === 0) {
    return whole(...withEndings(view, [subjectPiece(view, ask, only, false)]));
  }
  if ((ask === 'discount' || ask === 'offer') && !view.discountsComplete) {
    return whole(plain(`Discounts and offers are unavailable, because ${DISCOUNTS_INCOMPLETE}.`));
  }
  let intro: Piece | null = null;
  if (ask === 'unitPrice' || ask === 'linePrice') {
    const missing = pricesMissing(view, ask);
    if (missing !== null) return whole(missing);
    const which = ask === 'unitPrice' ? 'unit prices' : 'line prices';
    if (linesOf(subjects).length > 0) intro = plain(`These are the ${which}.`);
  }
  // Said once for all of them, unless some of the items that were named are not on the bill.
  const onBillOnce = ask === 'onBill' && of !== 'named' && of !== 'removed';
  if (onBillOnce) intro = plain('These are on your bill.');
  const asked = onBillOnce ? 'quantity' : ask;
  const entries = subjects.map((subject) => subjectPiece(view, asked, subject, true));
  return paged(view, from, entries, { intro });
}

/* ------------------------------------------------------------------------------------------ *
 * Counts
 * ------------------------------------------------------------------------------------------ */

/** How many units these lines have in all; null when one of them cannot be told. */
function unitsInAll(lines: readonly LineFacts[]): number | null {
  if (!lines.every(({ quantity }) => toQuantity(quantity).ok)) return null;
  return lines.reduce((sum, { quantity }) => sum + quantity, 0);
}

/** "Four different items are on your bill, five units in all." */
export function countOnBill(lines: readonly LineFacts[]): Piece {
  const items = once(lines.map(({ item }) => item)).length;
  const units = unitsInAll(lines);
  const [only] = lines;
  if (lines.length === 1 && only !== undefined) {
    const { text, states } = quantityPiece(only);
    return { text: `One item is on your bill. ${text}`, states };
  }
  const start =
    items === 1
      ? 'One item is on your bill'
      : `${capitalized(sumInWords(items) ?? 'several')} different items are on your bill`;
  if (units === null) {
    return plain(`${start}. The number of units in all is unavailable right now.`);
  }
  const inAll = units === items ? 'one of each' : `${sumInWords(units) ?? 'many'} units in all`;
  return { text: `${start}, ${inAll}.`, states: restingOn('quantity', lines) };
}

/** "Two items were taken off your bill, bread and tea.", and what is on it again. */
export function countRemoved(
  view: BasketFacts,
  subjects: readonly Subject[],
  from: number,
): OpenPieces {
  const off = subjects.filter(isOff);
  const count = sumInWords(off.length) ?? 'several';
  const names = namesOf(off.map(({ item }) => item));
  const verb = off.length === 1 ? 'item was' : 'items were';
  const gone: Piece = {
    text: `${capitalized(count)} ${verb} taken off your bill, ${names}.`,
    states: off.flatMap(({ removed }) => (removed === null ? [] : about('quantity', removed))),
  };
  const again = subjects
    .filter(isLine)
    .map((subject) => subjectPiece(view, 'onBill', subject, true));
  return paged(view, from, again, { intro: off.length === 0 ? null : gone });
}

/** What is counted when the question is about some of the items on the bill, and how it is told. */
function countIntro(of: Scope, count: number): { readonly intro: Piece; readonly ask: Ask } | null {
  const items = count === 1 ? 'One item' : `${capitalized(sumInWords(count) ?? 'several')} items`;
  const has = `${items} on your bill ${count === 1 ? 'has' : 'have'}`;
  switch (of) {
    case 'discounted':
      return { intro: plain(`${has} a discount.`), ask: 'discount' };
    case 'offered':
      return { intro: plain(`${has} an offer that is not on it yet.`), ask: 'offer' };
    case 'several':
      return { intro: plain(`${has} a quantity above one.`), ask: 'quantity' };
    default:
      return null;
  }
}

function countPieces(
  view: BasketFacts,
  { ask, of }: OpenQuestion,
  subjects: readonly Subject[],
  from: number,
): OpenPieces {
  const lines = linesOf(subjects);
  if (of === 'all') return whole(countOnBill(lines));
  if (of === 'removed') return countRemoved(view, subjects, from);
  const counted = ask === 'itemCount' ? countIntro(of, lines.length) : null;
  const asked = counted?.ask ?? 'quantity';
  const entries = subjects.map((subject) => subjectPiece(view, asked, subject, true));
  if (counted !== null) return paged(view, from, entries, { intro: counted.intro });
  if (lines.length < 2) return paged(view, from, entries);
  const units = unitsInAll(lines);
  const items = once(lines.map(({ item }) => item)).length;
  const outro =
    ask === 'itemCount'
      ? `That is ${sumInWords(items) ?? 'several'} ${items === 1 ? 'item' : 'different items'} on your bill.`
      : units === null
        ? 'The number of units in all is unavailable right now.'
        : `That is ${sumInWords(units) ?? 'many'} units in all.`;
  return paged(view, from, entries, { outro: plain(outro) });
}

/* ------------------------------------------------------------------------------------------ *
 * Sums and comparisons
 * ------------------------------------------------------------------------------------------ */

/** The sum of these amounts; null when one of them is missing or no amount. */
function sumOf(amounts: readonly (number | null)[]): Paise | null {
  const valid: Paise[] = [];
  for (const amount of amounts) {
    const checked = toPaise(amount);
    if (!checked.ok) return null;
    valid.push(checked.value);
  }
  const sum = sumPaise(valid);
  return sum.ok ? sum.value : null;
}

/** The items of a question that are not on the bill, each said to be so. */
function notes(of: Scope, subjects: readonly Subject[]): readonly Piece[] {
  const off = subjects.filter(isOff);
  if (of === 'store') return [storeIntro(off.length)];
  return off.map(notOnBill);
}

/** What several lines cost together: the sum of their line prices. */
function sumOfLines(view: BasketFacts, lines: readonly LineFacts[]): Piece {
  const names = capitalized(namesOf(lines.map(({ item }) => item)));
  const missing = pricesMissing(view, 'linePrice');
  if (missing !== null) return missing;
  const parts = lines.map((line) =>
    linePriceParts(view, line) === null ? null : line.linePricePaise,
  );
  const sum = sumOf(parts);
  const amount = sum === null ? null : moneyInWords(sum);
  if (amount === null) {
    return plain(
      `What ${namesOf(lines.map(({ item }) => item))} cost together is unavailable right now.`,
    );
  }
  const after = lines.some(({ discountPaise }) => discountPaise !== 0) ? ', after discounts' : '';
  return {
    text: `${names} cost ${amount} together${after}.`,
    states: restingOn('linePrice', lines),
  };
}

/** What one of each of several items off the bill costs, by the store's list. */
function sumOfStore(view: BasketFacts, subjects: readonly OffBill[]): Piece {
  if (!view.pricesComplete) return plain(noStorePrice(view));
  const sum = sumOf(subjects.map(({ store }) => store?.unitPricePaise ?? null));
  const amount = sum === null ? null : moneyInWords(sum);
  if (amount === null) return plain("The store's prices cannot be checked right now.");
  const names = namesOf(subjects.map(({ item }) => item));
  const offers = subjects.some(({ store }) => offerOf(store) !== null) ? ', without any offer' : '';
  return plain(`One each of ${names} costs ${amount} at the store's prices${offers}.`);
}

function sumPieces(view: BasketFacts, of: Scope, subjects: readonly Subject[]): OpenPieces {
  const lines = linesOf(subjects);
  const [line] = lines;
  const off = subjects.filter(isOff);
  if (line === undefined) return whole(...notes(of, subjects), sumOfStore(view, off));
  const cost =
    lines.length === 1 ? onBillPiece(view, 'linePrice', line, false) : sumOfLines(view, lines);
  return whole(...notes(of, subjects), cost);
}

/** An item in a comparison of prices. */
interface Priced {
  readonly paise: number | null;
  /** What the price is for, for example "two packets of instant coffee". */
  readonly what: string;
  readonly states: readonly Question[];
}

/** "for one bag of rice and for two boxes of tea": after six, how many more there are. */
const forEach = (prices: readonly Priced[]): string =>
  cappedList(prices.map(({ what }) => `for ${what}`));

/**
 * The highest or the lowest price among these items, and every item that has it. Lines on the bill
 * are compared by their line prices. With an item among them that is not on the bill, which has no
 * line price, all are compared by the price of one unit. The words say which. They rest on the price of
 * every line compared, since another line can take the place of the one they name.
 */
function comparePrices(
  view: BasketFacts,
  { ask, of }: OpenQuestion,
  subjects: readonly Subject[],
): OpenPieces {
  const byUnit = subjects.some(isOff);
  const field = byUnit ? 'unitPrice' : 'linePrice';
  const before = of === 'store' ? [] : notes(of, subjects);
  const missing = pricesMissing(view, field);
  if (missing !== null) return whole(...before, missing);
  const prices = subjects.map((subject): Priced => {
    if (subject.kind === 'offBill') {
      const paise = subject.store?.unitPricePaise ?? null;
      return { paise, what: `one ${subject.item.unit} of ${nameOf(subject.item)}`, states: [] };
    }
    const { line } = subject;
    const states = about(field, line);
    if (byUnit) {
      const what = `one ${line.item.unit} of ${nameOf(line.item)}`;
      return { paise: line.unitPricePaise, what, states };
    }
    const parts = linePriceParts(view, line);
    if (parts === null) return { paise: null, what: '', states: [] };
    const discount = parts.after.replace(/^,/, '');
    const what = `${parts.units} of ${nameOf(line.item)}${discount}`;
    return { paise: line.linePricePaise, what, states };
  });
  const which = byUnit ? 'unit price' : 'line price';
  const amounts = prices.map(({ paise }) => paise).filter((paise) => toPaise(paise).ok) as number[];
  if (amounts.length < prices.length) {
    return whole(...before, plain('The prices cannot be compared right now.'));
  }
  const best = ask === 'dearest' ? Math.max(...amounts) : Math.min(...amounts);
  const amount = moneyInWords(best) ?? '';
  const winners = prices.filter(({ paise }) => paise === best);
  const extreme = `${ask === 'dearest' ? 'highest' : 'lowest'} ${which}`;
  const start =
    of === 'all' ? `The ${extreme} on your bill is` : `${amongWords(of)}the ${extreme} is`;
  return whole(...before, {
    text: `${start} ${amount}, ${forEach(winners)}.`,
    states: prices.flatMap(({ paise, states }) => (paise === best ? states : states.map(unsaid))),
  });
}

/** The largest quantity among these lines, and every item that has it. Rests on all their quantities. */
function mostUnits(view: BasketFacts, of: Scope, subjects: readonly Subject[]): OpenPieces {
  const lines = linesOf(subjects);
  const before = notes(of, subjects);
  const [first] = lines;
  if (first === undefined) return whole(...before);
  if (lines.length === 1) return whole(...before, quantityPiece(first));
  if (unitsInAll(lines) === null) {
    return whole(...before, plain('Item quantities are unavailable right now.'));
  }
  const most = Math.max(...lines.map(({ quantity }) => quantity));
  if (most === 1 && of === 'all') {
    return whole({ text: repeatsAnswer(view), states: [{ field: 'repeats' }] });
  }
  const winners = lines.filter(({ quantity }) => quantity === most);
  const [only] = winners;
  const names = namesOf(winners.map(({ item }) => item));
  const each = `${countInWords(most) ?? ''} each`;
  const count =
    winners.length === 1 && only !== undefined ? (unitsOf(only.item, most) ?? '') : each;
  const verb = winners.length === 1 ? 'has' : 'have';
  const text =
    of === 'all'
      ? `${capitalized(names)} ${verb} the largest quantity on your bill, ${count}.`
      : `${amongWords(of)}${names} ${verb} the largest quantity, ${count}.`;
  const states = lines.flatMap((line) =>
    line.quantity === most ? about('quantity', line) : restingOn('quantity', [line]),
  );
  return whole(...before, { text, states });
}

/* ------------------------------------------------------------------------------------------ *
 * The bill without its discounts, and what they come to
 * ------------------------------------------------------------------------------------------ */

const discountedLines = (view: BasketFacts): readonly LineFacts[] =>
  linesOnBill(view).filter(({ discountPaise }) => discountPaise !== 0);

/**
 * The bill without its discounts. With none on it, that is the current total, said after what there is
 * of discounts and offers (`discountsTotal`): that every item is at its full price does not tell a
 * caller of an offer that waits.
 */
function totalBeforeDiscounts(view: BasketFacts, from: number): OpenPieces {
  const total = totalPiece(view);
  const complete = view.pricesComplete && view.discountsComplete;
  if (!complete || linesOnBill(view).length === 0) return whole(total);
  const discounted = discountedLines(view);
  if (discounted.length === 0) return discountsTotal(view, from, total);
  const taken = sumOf(discounted.map(({ discountPaise }) => discountPaise));
  const before = sumOf([view.totalPaise, taken]);
  const words = [before, taken].map((paise) => (paise === null ? null : moneyInWords(paise)));
  const [beforeWords, takenWords] = words;
  if (beforeWords == null || takenWords == null) {
    return whole(plain('The total before discounts is unavailable right now.'), total);
  }
  return whole(
    {
      text: `Before discounts, your bill comes to ${beforeWords}. Discounts take off ${takenWords} in all.`,
      states: restingOn('discount', discounted),
    },
    total,
  );
}

/** What the discounts come to, and the offers that wait. `outro` is said once nothing is left of them. */
function discountsTotal(view: BasketFacts, from: number, outro: Piece | null = null): OpenPieces {
  const discounted = discountedLines(view);
  const all = discountPieces(view);
  const taken = sumOf(discounted.map(({ discountPaise }) => discountPaise));
  const amount = taken === null ? null : moneyInWords(taken);
  // Also when the discounts are not known, or when nothing is on the bill: this says so.
  if (!view.discountsComplete || amount === null) return paged(view, from, all, { outro });
  const waiting = linesOnBill(view).filter((line) => offerOn(view, line).kind === 'waiting');
  if (discounted.length === 0) {
    // Every offer there is, and that others cannot be checked when that is so.
    return paged(view, from, all, {
      intro: waiting.length === 0 ? null : fullPricePiece(view),
      outro,
    });
  }
  const intro: Piece = {
    text: `Discounts take ${amount} off your bill in all.`,
    states: restingOn('discount', discounted),
  };
  if (waiting.length === 0) return whole(intro, ...(outro === null ? [] : [outro]));
  const entries = waiting.map((line) => discountPiece(view, line));
  return paged(view, from, entries, { intro, outro });
}

/* ------------------------------------------------------------------------------------------ *
 * What the total would be
 * ------------------------------------------------------------------------------------------ */

/** What a "what if" means for one item. */
type Plan =
  /** A change to work out, and its words after `how`. */
  | {
      readonly kind: 'change';
      readonly change: WouldBeChange;
      readonly how: 'with' | 'added' | 'without' | 'offer';
      readonly words: string;
    }
  /** Nothing would change for it, and why. */
  | { readonly kind: 'none'; readonly pieces: readonly Piece[] }
  /** No total can be worked out, and why. */
  | { readonly kind: 'stop'; readonly pieces: readonly Piece[] };

const none = (...pieces: readonly Piece[]): Plan => ({ kind: 'none', pieces });
const stop = (...pieces: readonly Piece[]): Plan => ({ kind: 'stop', pieces });

function offerPlan(view: BasketFacts, subject: Subject): Plan {
  if (subject.kind === 'offBill') return none(offBillPiece(view, 'offer', subject));
  const { line } = subject;
  const offer = offerOn(view, line);
  if (offer.kind === 'unknown') return stop(...withEndings(view, [discountPiece(view, line)]));
  if (offer.kind !== 'waiting') return none(offerPiece(view, line));
  return {
    kind: 'change',
    change: { kind: 'applyOffer', lineId: line.lineId, offerPaise: offer.paise },
    how: 'offer',
    words: nameOf(line.item),
  };
}

function quantityPlan(view: BasketFacts, { ask, number }: OpenQuestion, subject: Subject): Plan {
  const now = subject.kind === 'onBill' ? subject.line.quantity : 0;
  const item = itemOf(subject);
  if (!toQuantity(now).ok) {
    return stop(plain(`The quantity of ${nameOf(item)} is unavailable right now.`));
  }
  const target = ask === 'totalIfRemoved' ? 0 : ask === 'totalIfChange' ? now + number : number;
  if (subject.kind === 'offBill' && ask === 'totalIfChange' && number < 0) {
    return none(notOnBill(subject));
  }
  const units = unitsOf(item, target);
  if (units === null) return stop(plain(OUT_OF_RANGE));
  const words = `${units} of ${nameOf(item)}`;
  if (subject.kind === 'offBill') {
    if (target === 0) return none(notOnBill(subject));
    const unitPricePaise = subject.store?.unitPricePaise;
    if (unitPricePaise === undefined) {
      return stop(notOnBill(subject), plain(noStorePrice(view)));
    }
    const change: WouldBeChange = { kind: 'addItem', unitPricePaise, quantity: target };
    return { kind: 'change', change, how: 'added', words };
  }
  const { line } = subject;
  if (target === now) {
    return none({
      text: `The register already shows ${words}.`,
      states: about('quantity', line),
    });
  }
  return {
    kind: 'change',
    change: { kind: 'setQuantity', lineId: line.lineId, absoluteQuantity: target },
    how: target === 0 ? 'without' : 'with',
    words: target === 0 ? nameOf(item) : words,
  };
}

/** The current total, as the last sentence of an answer about what it would be. */
const closingTotal = (view: BasketFacts): Piece => ({ ...totalPiece(view), closes: 'total' });

/**
 * The pieces of several answers that are said in one line, with what closes an answer about what the
 * total would be said once for all of them, after the last: that each was worked out on its own, when
 * there are two totals or more, that the bill has not changed, and the current total. A single such
 * answer keeps its own closing sentences.
 */
export function sharingTheClose(
  view: BasketFacts,
  answers: readonly OpenPieces[],
): readonly OpenPieces[] {
  const closes = ({ pieces }: OpenPieces, by?: Piece['closes']): boolean =>
    pieces.some((piece) => piece.closes !== undefined && (by === undefined || piece.closes === by));
  const closed = answers.filter((answer) => closes(answer));
  if (closed.length < 2) return answers;
  const totals = closed.filter((answer) => closes(answer, 'unchanged')).length;
  const close: readonly Piece[] = [
    ...(totals > 1 ? [EACH_ON_ITS_OWN] : []),
    ...(totals > 0 ? [NOT_CHANGED] : []),
    closingTotal(view),
  ];
  return answers.map((answer) =>
    closes(answer)
      ? {
          ...answer,
          pieces: [
            ...answer.pieces.filter((piece) => piece.closes === undefined),
            ...(answer === closed.at(-1) ? close : []),
          ],
        }
      : answer,
  );
}

/** "With one packet of instant coffee and without bread" */
function changesInWords(plans: readonly Extract<Plan, { readonly kind: 'change' }>[]): string {
  const of = (how: (typeof plans)[number]['how']): readonly string[] =>
    plans.filter((plan) => plan.how === how).map(({ words }) => words);
  const parts = [
    { words: of('with'), say: (list: string) => `with ${list}` },
    { words: of('added'), say: (list: string) => `with ${list} added` },
    {
      words: of('offer'),
      say: (list: string) => `with the ${of('offer').length === 1 ? 'offer' : 'offers'} on ${list}`,
    },
    { words: of('without'), say: (list: string) => `without ${list}` },
  ];
  const said = parts
    .filter(({ words }) => words.length > 0)
    .map(({ words, say }) => say(cappedList(words)));
  return capitalized(listed(said));
}

function wouldBePieces(
  view: BasketFacts,
  question: OpenQuestion,
  subjects: readonly Subject[],
  from: number,
): OpenPieces {
  const { ask, of } = question;
  const because = !view.pricesComplete
    ? PRICES_INCOMPLETE
    : !view.discountsComplete
      ? DISCOUNTS_INCOMPLETE
      : null;
  if (because !== null) return whole(plain(`I can't work that out, because ${because}.`));
  if (view.state === 'CLOSED') return whole(plain(CHECKOUT_CLOSED));
  let asked = subjects;
  if (ask === 'totalIfOffer' && of !== 'named') {
    // Of a whole group, only the items with an offer to apply are meant.
    if (of === 'store') return storeList(view, 'offer', subjects, from);
    asked = subjects.filter(
      (subject) => isLine(subject) && offerOn(view, subject.line).kind === 'waiting',
    );
    if (asked.length === 0) {
      // None of them has one: why, for each.
      return of === 'all'
        ? offersOnBill(view, from)
        : eachItem(view, { ...question, ask: 'offer' }, subjects, from);
    }
  }
  const plans = asked.map((subject) =>
    ask === 'totalIfOffer' ? offerPlan(view, subject) : quantityPlan(view, question, subject),
  );
  const stopped = plans.find((plan) => plan.kind === 'stop');
  if (stopped !== undefined) return whole(...stopped.pieces);
  const changes = plans.filter((plan) => plan.kind === 'change');
  const unchanged = plans.flatMap((plan) => (plan.kind === 'none' ? plan.pieces : []));
  if (changes.length === 0) {
    const why = of === 'store' ? [storeIntro(asked.length)] : unchanged;
    return paged(view, from, why, { outro: closingTotal(view) });
  }
  const now = wouldBeTotal(view, []);
  const would = wouldBeTotal(
    view,
    changes.map(({ change }) => change),
  );
  // The register's own total is what it is compared with, so the lines must give that one, each
  // with nothing missing.
  const complete = linesOnBill(view).every((line) => linePriceParts(view, line) !== null);
  if (!complete || !now.ok || now.value !== view.totalPaise || !would.ok) {
    return whole(plain(CANNOT_WORK_OUT));
  }
  const amount = moneyInWords(would.value) ?? '';
  // Of a whole group, what stays as it is needs no words.
  return whole(
    ...(of === 'named' ? unchanged : []),
    plain(`${changesInWords(changes)}, your total would be ${amount}.`),
    NOT_CHANGED,
    closingTotal(view),
  );
}

/* ------------------------------------------------------------------------------------------ *
 * The answer
 * ------------------------------------------------------------------------------------------ */

/**
 * The one short line for a question whose answer neither the bill nor the store's list holds. It is
 * also what the call says before it offers to ask the cashier, and it holds no question mark.
 */
export const NO_DATA = "I don't have that information.";

/** What neither the bill nor the store's list can tell, and what they can as they stand. */
function noData(view: BasketFacts): Piece {
  const known = [
    'what is on your bill',
    'the sizes',
    ...(view.pricesComplete ? ['the prices'] : []),
    ...(view.discountsComplete ? ['the discounts'] : []),
  ];
  return plain(`${NO_DATA} I can tell you ${listed(known)}.`);
}

/** Why an open question cannot be answered now. */
export function openUnavailable(ask: Ask, reason: FactsUnavailableReason): string {
  switch (ask) {
    case 'quantity':
    case 'unitCount':
    case 'mostUnits':
      return unavailableAnswer('repeats', reason);
    case 'discount':
    case 'offer':
    case 'discountsTotal':
      return unavailableAnswer('discount', reason);
    case 'total':
    case 'totalBeforeDiscounts':
    case 'totalIfQuantity':
    case 'totalIfChange':
    case 'totalIfRemoved':
    case 'totalIfOffer':
      return unavailableAnswer('total', reason);
    case 'changes':
      return unavailableAnswer('changes', reason);
    case 'noData':
      return `${NO_DATA} ${unavailableAnswer('bill', reason)}`;
    default:
      return unavailableAnswer('bill', reason);
  }
}

/** The answer about the items a question means. */
function aboutItems(
  view: BasketFacts,
  question: OpenQuestion,
  subjects: readonly Subject[],
  from: number,
): OpenPieces {
  const { ask, of } = question;
  switch (ask) {
    case 'itemCount':
    case 'unitCount':
      return of === 'store'
        ? storeList(view, ask, subjects, from)
        : countPieces(view, question, subjects, from);
    case 'sum':
    case 'dearest':
    case 'cheapest': {
      const [only, ...others] = subjects;
      if (only !== undefined && others.length === 0 && of !== 'all') {
        // One item has no sum and nothing to compare it with: its price.
        const price = only.kind === 'offBill' ? 'unitPrice' : 'linePrice';
        return whole(subjectPiece(view, price, only, false));
      }
      return ask === 'sum'
        ? sumPieces(view, of, subjects)
        : comparePrices(view, question, subjects);
    }
    case 'mostUnits':
      return mostUnits(view, of, subjects);
    case 'totalIfQuantity':
    case 'totalIfChange':
    case 'totalIfRemoved':
    case 'totalIfOffer':
      return wouldBePieces(view, question, subjects, from);
    case 'discount':
      // Which items have a discount is asked by a caller who wants to hear of the offers too.
      if (of === 'all' || of === 'discounted') return paged(view, from, discountPieces(view));
      break;
    case 'offer':
      if (of === 'all') return offersOnBill(view, from);
      break;
    default:
      break;
  }
  return of === 'store'
    ? storeList(view, ask, subjects, from)
    : eachItem(view, question, subjects, from);
}

/** The scopes that only the discounts and offers of the bill can tell. */
function scopeUnknown(view: BasketFacts, of: Scope): Piece | null {
  if (of !== 'discounted' && of !== 'offered') return null;
  if (!view.discountsComplete) {
    const which = of === 'discounted' ? 'Discounts' : 'Offers';
    return plain(`${which} are unavailable, because ${DISCOUNTS_INCOMPLETE}.`);
  }
  const unknown =
    of === 'offered' && linesOnBill(view).some((line) => offerOn(view, line).kind === 'unknown');
  return unknown ? plain(OFFERS_UNKNOWN) : null;
}

/**
 * The pieces of the answer to an open question from a view that can give facts. None for the status
 * of a request, which needs the request, and for a question that is not one.
 */
export function openPieces(view: BasketFacts, question: OpenQuestion, from = 0): OpenPieces {
  const { ask, of, items } = question;
  switch (ask) {
    case 'status':
      return whole();
    case 'total':
      return whole(totalPiece(view));
    case 'changes':
      return whole({ text: changesAnswer(view), states: [{ field: 'changes' }] });
    case 'totalBeforeDiscounts':
      return totalBeforeDiscounts(view, from);
    case 'discountsTotal':
      return discountsTotal(view, from);
    case 'noData':
      return whole(noData(view));
    // Of the whole bill, these are the bill read out and its total, also when nothing is on it.
    case 'line':
      if (of === 'all') return billPieces(view, from);
      break;
    case 'sum':
      if (of === 'all') return whole(totalPiece(view));
      break;
    default:
      break;
  }
  if (question.unclear === true) return whole(plain(WHICH_ITEM));
  const unknown = scopeUnknown(view, of);
  if (unknown !== null) return whole(unknown);
  const subjects = subjectsOf(view, question);
  if (subjects.length === 0) return noneMeant(view, of, from);
  const answer = aboutItems(view, question, subjects, from);
  // The rest is said once nothing is left of a list.
  if (answer.next !== null) return answer;
  const { pieces } = answer;
  if (of === 'removed') {
    const known = reductionsKnown(view);
    // Before a total that would be: after it, what the bill was changed by would seem to belong to it.
    const wouldBe = pieces.some(({ closes }) => closes !== undefined);
    return { next: null, pieces: wouldBe ? [...known, ...pieces] : [...pieces, ...known] };
  }
  const missing = of === 'named' && items.some((key) => subjectsNamed(view, key).length === 0);
  return missing ? { next: null, pieces: [...pieces, plain(CANNOT_FIND_ONE)] } : answer;
}
