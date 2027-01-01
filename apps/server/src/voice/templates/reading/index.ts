/**
 * The words of the reading of the bill: what is said, without a question, of each item as it is
 * scanned, of every change of the bill, of the total and at Ready (docs/FEATURES.md, F03 and F06).
 *
 * The rules at the head of `templates/query/index.ts` hold for them. Beside those:
 * - The words are for a shopper who only listens. They stand alone: whoever missed everything before
 *   still hears nothing false. They are short, since a scan follows a scan.
 * - They tell the bill as the view shows it when they are rendered, never what happened in between.
 * - `states` names what the words say, as `voice/session/facts` reads it: a line price stands for the
 *   price, the quantity and the discount it is for. An item named without a count is told as one of
 *   it. A fact that cannot be given is not named.
 * - They are neutral. A second packet is told as two packets, and no difference is told as a saving.
 * - An offer of the store is told as a discount only once it is on the line.
 * - Only `READ_EVERY_ITEM` asks something that a yes could be said to.
 * - Every function is pure and never throws. From facts that are none, `readingWords`, `openingLine`
 *   and `readingTotal` give empty words, which the speech queue drops.
 */
import { toQuantity } from '@hear-my-cart/domain/money';

import type {
  BasketFacts,
  BasketView,
  LineFacts,
  Question,
  SpokenItem,
} from '../../../services/facade.js';
import { reviewTotalWords } from '../outcomes/index.js';
import {
  NO_ITEMS,
  discountNow,
  discountPiece,
  linePriceParts,
  linesOnBill,
  textOf,
  totalSentence,
  withEndings,
  type Piece,
} from '../query/bill.js';
import { offerOn, sameItem } from '../query/offers.js';
import {
  about,
  countOnBill,
  countRemoved,
  isOff,
  linePiece,
  notOnBill,
  subjectsOf,
  totalPiece,
} from '../query/open.js';
import {
  capitalized,
  listed,
  moneyInWords,
  nameOf,
  sizeOf,
  startOf,
  unitsOf,
} from '../query/words.js';
import { measureInWords } from './size.js';

/* ------------------------------------------------------------------------------------------ *
 * Fixed words
 * ------------------------------------------------------------------------------------------ */

/** On connecting, with nothing on the bill yet. */
export const NOTHING_SCANNED = 'Nothing is scanned yet. I will read each item as it is scanned.';

/** Once in a call: what the shopper can do beside listening. */
export const HOW_TO_CHANGE =
  'You can ask me anything about it, or say only totals, or stop reading.';

/** To a shopper who asks what they were not told yet, before the total, when that is nothing. */
export const NOTHING_NEW = 'Nothing is new on your bill.';

/**
 * After a reply about the alerts while every item is read: turned on or off, they change nothing then.
 */
export const HEARD_ANYWAY = 'For now I read every item and every change anyway.';

/** The offer at Ready to read the whole bill. The only question of the reading. */
export const READ_EVERY_ITEM = 'Shall I read every item?';

/** The bill was lost while a question about it was being worked out. */
export const BILL_LOST_WHILE_ASKED =
  'I cannot check your bill right now. Please ask me again in a little while.';

const EVERY_ITEM_AGAIN = 'To hear every item again, say read every item.';

/** The answer to a shopper who wants every item read. */
export const READING_ITEMS = 'From now on I will read every item as it is scanned.';

/** The answer to a shopper who wants only the totals. */
export const READING_TOTALS = `From now on I will read only the total, when it changes. ${EVERY_ITEM_AGAIN}`;

/** The answer to a shopper who wants nothing read. */
export const READING_NOTHING = `From now on I will read the bill only when you ask. ${EVERY_ITEM_AGAIN}`;

/** The first sentence at Ready, as the review total begins (`templates/outcomes`). */
const MARKED_READY = 'Your basket is marked ready for checkout.';
/** The key that says the words at Ready again, as the review total names it. */
const REPEAT_KEY = 'Press 7 to hear it again.';

/* ------------------------------------------------------------------------------------------ *
 * What is given and what is told
 * ------------------------------------------------------------------------------------------ */

/** Words of the reading, and the single facts of the bill that they state (as `Piece.states`). */
export interface ReadingWords {
  readonly text: string;
  readonly states: readonly Question[];
}

/** What the shopper was last told of an item. A null part was never told. */
export interface ToldItem {
  /** Zero when the shopper was told that the item is off the bill. */
  readonly quantity: number | null;
  readonly linePricePaise: number | null;
  readonly discountPaise: number | null;
}

/** An item whose place on the bill differs from what was told of it. */
export interface ReadingChange {
  readonly item: SpokenItem;
  /** Null when nothing of the item was ever told. */
  readonly told: ToldItem | null;
  /** The item's line as the bill shows it now; null when it is not on the bill any more. */
  readonly line: LineFacts | null;
}

/** A change of an item that is on the bill. */
type OnBill = ReadingChange & { readonly line: LineFacts };

const isOnBill = (change: ReadingChange): change is OnBill =>
  change.line !== null && change.line.quantity !== 0;

const NOTHING: ReadingWords = Object.freeze({ text: '', states: Object.freeze([]) });

/** The words, or none when the facts are no facts. */
function orNothing(words: () => ReadingWords): ReadingWords {
  try {
    return words();
  } catch {
    return NOTHING;
  }
}

/** These pieces said one after the other. */
const together = (pieces: readonly Piece[], mayAsk = true): ReadingWords => ({
  text: textOf(pieces, mayAsk),
  states: pieces.flatMap(({ states }) => states),
});

/** How what was told of an item differs from its line now. */
interface Difference {
  /** Nothing of the item was told. */
  readonly first: boolean;
  /** The quantity that was told, when it is another one now. */
  readonly quantityFrom: number | null;
  /** Another discount was told, and the one now can be said. */
  readonly discount: boolean;
  /** Another line price was told. */
  readonly price: boolean;
}

function differenceOf(view: BasketFacts, { told, line }: OnBill): Difference {
  const checked = toQuantity(told?.quantity);
  const quantity = checked.ok ? checked.value : null;
  // What was told of a line that was taken off since does not hold for the line the item has now.
  const same = quantity !== 0;
  const price = told?.linePricePaise ?? null;
  const discount = told?.discountPaise ?? null;
  return {
    first: quantity === null && price === null && discount === null,
    quantityFrom: quantity === line.quantity ? null : quantity,
    price: same && price !== null && price !== line.linePricePaise,
    discount:
      same &&
      discount !== null &&
      discount !== line.discountPaise &&
      discountNow(view, line) !== null,
  };
}

/* ------------------------------------------------------------------------------------------ *
 * One item
 * ------------------------------------------------------------------------------------------ */

/**
 * The end of a phrase about a line: ", four hundred rupees" with what a discount leaves, or that the
 * price is unavailable, then with the discount when that alone can be given.
 */
function pricePart(view: BasketFacts, line: LineFacts, now = false): Piece {
  const parts = linePriceParts(view, line);
  if (parts !== null) {
    const text = `, ${parts.amount}${now ? ' now' : ''}${parts.after}`;
    return { text, states: about('linePrice', line) };
  }
  const discount =
    view.discountsComplete && line.discountPaise !== 0 ? moneyInWords(line.discountPaise) : null;
  return {
    text: `, price unavailable${discount === null ? '' : `, with a discount of ${discount}`}`,
    states: [...about('quantity', line), ...(discount === null ? [] : about('discount', line))],
  };
}

/** A sentence that ends with the price of a line. */
function priced(view: BasketFacts, line: LineFacts, words: string): Piece {
  const { text, states } = pricePart(view, line);
  return { text: `${words}${text}.`, states };
}

/**
 * The first time an item is told: "Rice, five kilos, four hundred rupees.", or "Instant coffee, two
 * packets of two hundred grams, four hundred eighty rupees."
 */
function firstPiece(view: BasketFacts, line: LineFacts, units: string): Piece {
  const { item } = line;
  const measure = measureInWords(item);
  const labelled = item.size.trim() !== '';
  const one = measure ?? sizeOf(item);
  const several =
    measure !== null ? `${units} of ${measure}` : labelled ? `${sizeOf(item)}, ${units}` : units;
  const { text, states } = priced(
    view,
    line,
    `${startOf(item)}, ${line.quantity === 1 ? one : several}`,
  );
  return { text, states: labelled ? [...about('size', line), ...states] : states };
}

/** What differs from what was told of an item, as the bill has it now. */
function changedPieces(view: BasketFacts, change: OnBill, units: string): readonly Piece[] {
  const { line } = change;
  const { quantityFrom, discount, price } = differenceOf(view, change);
  const name = startOf(line.item);
  const discounted: Piece = {
    text: discountNow(view, line) ?? '',
    states: about('discount', line),
  };
  if (quantityFrom !== null) {
    const fewer = line.quantity < quantityFrom;
    const count = capitalized(fewer ? `${units} left on your bill` : `${units} now`);
    // A discount that is on the line is told with its price, one that was taken off by itself.
    if (discount && line.discountPaise === 0) {
      const now = priced(view, line, count);
      // A line price stands for its discount, also for none.
      const stands = linePriceParts(view, line) !== null;
      return [stands ? { ...discounted, states: [] } : discounted, now];
    }
    const again = line.quantity === quantityFrom + 1 ? ' again' : '';
    return [priced(view, line, `${name}${again}. ${count}`)];
  }
  if (discount) {
    const amount = linePriceParts(view, line)?.amount;
    if (amount === undefined) return [discounted];
    const cost = line.quantity === 1 ? 'It costs' : `${capitalized(units)} cost`;
    // The price stands for the discount too.
    const costs = `${discounted.text} ${cost} ${amount} now.`;
    return [{ text: costs, states: about('linePrice', line) }];
  }
  return [priced(view, line, price ? `${name}. ${capitalized(units)} now` : `${name}, ${units}`)];
}

/** That an item is off the bill. */
function offPiece(view: BasketFacts, { item }: ReadingChange): Piece {
  const removed = [...view.removed, ...view.lines]
    .filter(({ quantity }) => quantity === 0)
    .findLast((line) => sameItem(line.item, item));
  return notOnBill({ kind: 'offBill', item, removed: removed ?? null, store: null });
}

function onePieces(view: BasketFacts, change: ReadingChange): readonly Piece[] {
  if (!isOnBill(change)) return [offPiece(view, change)];
  const { line } = change;
  const units = unitsOf(line.item, line.quantity);
  // Its quantity cannot be told, so its price cannot either.
  if (units === null) return [linePiece(view, line)];
  return differenceOf(view, change).first
    ? [firstPiece(view, line, units)]
    : changedPieces(view, change, units);
}

/* ------------------------------------------------------------------------------------------ *
 * Several items in one sentence
 * ------------------------------------------------------------------------------------------ */

/** "instant coffee, two packets now, four hundred eighty rupees" */
function phraseAmong(view: BasketFacts, change: OnBill): Piece {
  const { line } = change;
  const name = nameOf(line.item);
  const units = unitsOf(line.item, line.quantity);
  if (units === null) return { text: `${name}, quantity and price unavailable`, states: [] };
  const { quantityFrom, discount, price } = differenceOf(view, change);
  const recounted = quantityFrom !== null;
  const count = recounted || line.quantity > 1 ? `, ${units}${recounted ? ' now' : ''}` : '';
  const cost = pricePart(view, line, !recounted && (price || discount));
  const without = discount && line.discountPaise === 0;
  // A line price stands for its discount, also for none.
  const alone = without && linePriceParts(view, line) === null;
  return {
    text: `${name}${count}${cost.text}${without ? ', without a discount' : ''}`,
    states: [...cost.states, ...(alone ? about('discount', line) : [])],
  };
}

/**
 * All of them in one sentence. "And" stands before every name, so that an amount belongs to the name
 * before it. What was taken off comes last, after "but", so that nobody takes an item that is on the
 * bill for one that is off it.
 */
function amongPiece(view: BasketFacts, changes: readonly ReadingChange[]): Piece {
  const on = changes.filter(isOnBill).map((change) => phraseAmong(view, change));
  const gone = changes.filter((change) => !isOnBill(change));
  const names = listed(gone.map(({ item }) => nameOf(item)));
  const off =
    gone.length === 0 ? [] : [`${names} ${gone.length === 1 ? 'was' : 'were'} taken off your bill`];
  const staying = on.length === 0 ? [] : [on.map(({ text }) => text).join(', and ')];
  return {
    text: `${capitalized([...staying, ...off].join(', but '))}.`,
    states: [
      ...on.flatMap(({ states }) => states),
      ...gone.flatMap((change) => offPiece(view, change).states),
    ],
  };
}

/* ------------------------------------------------------------------------------------------ *
 * The reading
 * ------------------------------------------------------------------------------------------ */

/**
 * What is left to tell, from the bill as it is now. One change has sentences of its own: the item
 * with its size the first time, and what differs after that. Two to four are told in one sentence,
 * without sizes; more than four are the caller's to split, and are told in one sentence all the same,
 * so that nothing is left out. Without a change, no words.
 */
export function readingWords(view: BasketFacts, changes: readonly ReadingChange[]): ReadingWords {
  return orNothing(() => {
    const [only, ...others] = changes;
    if (only === undefined) return NOTHING;
    return together(others.length === 0 ? onePieces(view, only) : [amongPiece(view, changes)]);
  });
}

/** These lines of the bill, each by the phrase with which the whole bill is read out (`lineWords`). */
export function openingLine(view: BasketFacts, lines: readonly LineFacts[]): ReadingWords {
  return orNothing(() => together(lines.map((line) => linePiece(view, line))));
}

/** The total, or why it cannot be given: it is stated only when it is said. */
function totalNow(view: BasketFacts): Piece {
  const piece = totalPiece(view);
  return totalSentence(view) === null ? { ...piece, states: [] } : piece;
}

/**
 * The total, then each offer of the store for these lines that is not on the bill yet, and after the
 * last one that the cashier can be asked. That is left out with `mayAsk` false, as while a request of
 * the caller is open. The offers are read from the bill as it is now: one that was applied meanwhile,
 * or whose item was taken off, is left out, and one that is not known is not mentioned.
 */
export function readingTotal(
  view: BasketFacts,
  offers: readonly LineFacts[],
  mayAsk = true,
): ReadingWords {
  return orNothing(() => {
    const waiting = linesOnBill(view).filter(
      (line) =>
        view.discountsComplete &&
        offers.some(({ lineId }) => lineId === line.lineId) &&
        offerOn(view, line).kind === 'waiting',
    );
    const pieces = waiting.map((line) => discountPiece(view, line));
    return together([totalNow(view), ...withEndings(view, pieces)], mayAsk);
  });
}

/** How many items and units are on the bill; nothing when the words for the total say it is empty. */
function countPieces(view: BasketFacts): readonly Piece[] {
  const lines = linesOnBill(view);
  if (lines.length > 0) return [countOnBill(lines)];
  if (totalPiece(view).text.startsWith(NO_ITEMS)) return [];
  return [{ text: NO_ITEMS, states: [{ field: 'repeats' }] }];
}

/** The items that were taken off the bill and are not on it again: after six, how many more. */
function takenOffPieces(view: BasketFacts): readonly Piece[] {
  const removed = { ask: 'itemCount', of: 'removed', items: [], number: 0 } as const;
  const off = subjectsOf(view, removed).filter(isOff);
  return off.length === 0 ? [] : countRemoved(view, off, 0).pieces;
}

/** The price of each line that has one to give, as facts that words rest on and do not say. */
const restingOnPrices = (view: BasketFacts): readonly Question[] =>
  linesOnBill(view)
    .filter((line) => linePriceParts(view, line) !== null)
    .flatMap((line) => about('linePrice', line))
    .map((fact) => ({ ...fact, unnamed: true }));

/**
 * At Ready: that the basket is marked ready, how many items and units there are, what was taken off,
 * the total, then the last sentence. Otherwise the words are those of the review total
 * (`reviewTotalWords`), which has the same cases: a basket that is scanned again after an edit, one
 * that is closed, whose total stands alone as the call is ending, and a view that is not available.
 *
 * `end` gives the last sentence: the offer to read every item, the key that says the words again, or
 * none. The offer is made only while there are items that can be read: not from a view that is not
 * available, of an empty bill, or once the basket is closed. So whoever waits for a yes to it looks
 * whether the words end with `READ_EVERY_ITEM`.
 *
 * With `everyItem`, as while the call reads every item, the count rests on the line prices too. The
 * words are the same. What changes is the correction, when an item changes while they are being said:
 * it is the answer with the quantity, the price and any discount, and not the quantity alone, so that
 * a shopper who only listens hears what the item costs now. Where less is read, only the quantity is
 * corrected: nobody is told a price or a discount that no line gave.
 */
export function readyWords(
  view: BasketView,
  end: 'readItems' | 'key7' | 'none',
  everyItem = false,
): ReadingWords {
  const pieces: Piece[] = [];
  let offered = false;
  try {
    if (view.available && view.state === 'READY') {
      const ready: Piece = { text: MARKED_READY, states: [] };
      const counted = countPieces(view).map(({ text, states }) => ({
        text,
        states: everyItem ? [...states, ...restingOnPrices(view)] : states,
      }));
      pieces.push(ready, ...counted, ...takenOffPieces(view), totalNow(view));
      if (end === 'key7') pieces.push({ text: REPEAT_KEY, states: [] });
    } else {
      const states = view.available ? totalNow(view).states : [];
      pieces.push({ text: reviewTotalWords(view, end === 'key7'), states });
    }
    offered = view.available && view.state !== 'CLOSED' && linesOnBill(view).length > 0;
  } catch {
    return NOTHING;
  }
  if (end === 'readItems' && offered) pieces.push({ text: READ_EVERY_ITEM, states: [] });
  return together(pieces);
}
