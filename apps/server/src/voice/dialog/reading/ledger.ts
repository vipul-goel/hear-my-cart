import { isPaise, toQuantity } from '@hear-my-cart/domain/money';

import {
  MAX_LATEST_CHANGES,
  type BasketFacts,
  type ItemKey,
  type LineFacts,
  type Question,
  type SpokenItem,
} from '../../../services/facade.js';
import { lineIn, lineOnBill } from '../../session/facts/stated.js';
import { linePriceParts, linesOnBill, totalSentence } from '../../templates/query/bill.js';
import { offerOn, sameItem } from '../../templates/query/offers.js';
import type { ReadingChange, ToldItem } from '../../templates/reading/index.js';

/*
 * What the shopper has been told of the bill, and what differs from it on the bill now. Pure: the
 * reading (`index.ts`) keeps what was told and decides when to speak.
 *
 * There is no list of what happened. What is left to tell is the bill as it stands without what was
 * told of it. So an event that comes twice changes nothing, a change that was undone before it was
 * told leaves nothing, and items that came faster than they could be said are told as they stand.
 *
 * It is kept by item and not by line: an item that was taken off and scanned again before that was
 * told has another line and nothing to tell. And it is kept by fact, since a line can tell one fact
 * of an item and not the others: after an answer with the quantity alone the price is still to be told.
 *
 * What a line tells is a `Telling`: what was told before it, with what it adds. It is made as the
 * line is worded, from the bill the words came from, and it is taken over only once the line was
 * heard. Of a line that was cut off nobody knows how much was heard, and it may have been all of it.
 * So it has told nothing, and what it gave otherwise than was told before is in doubt (`doubting`):
 * that is left to tell whatever the bill says by then, also when it says again what was told before.
 * Without that, a shopper who heard of a loaf that it was taken off, in a line that counts as cut off,
 * would never hear that it was scanned again.
 *
 * A fact that cannot be said, as while the store's prices are incomplete, is not left to tell: no
 * line could tell it. It is, once it can be said, unless its value was told before.
 */

const FACTS = ['quantity', 'linePricePaise', 'discountPaise'] as const;
type Fact = (typeof FACTS)[number];

/**
 * What was last told of an item, with the item to name it by once it is off the bill. An item that a
 * line named with none of these facts has an entry too, since the shopper has heard of it.
 */
export interface ToldOf extends ToldItem {
  readonly item: SpokenItem;
  /** The facts that a line which was cut off gave otherwise since. */
  readonly doubtful: readonly Fact[];
}

/** The total as it can be said: its amount, or that it cannot be given. */
export type SayableTotal = number | 'unavailable';

/** What the shopper has been told of the bill. */
export interface Told {
  /** By item (`keyOf`). */
  readonly items: ReadonlyMap<string, ToldOf>;
  /** Null when no total was told. */
  readonly total: SayableTotal | null;
  /** A line that was cut off gave another total since. */
  readonly totalDoubtful: boolean;
  /** The items of which was told that the store has an offer which is not on the bill yet. */
  readonly offers: ReadonlySet<string>;
}

/** What was told once a line has been heard, from what was told before it. */
export type Telling = (told: Told) => Told;

export const NOTHING_TOLD: Told = Object.freeze({
  items: new Map<string, ToldOf>(),
  total: null,
  totalDoubtful: false,
  offers: new Set<string>(),
});

/** A line that tells nothing of the bill. */
export const TELLS_NOTHING: Telling = (told) => told;

export const keyOf = ({ sku, variant }: ItemKey): string => `${sku}:${variant}`;

/** Whether any fact of this item (`keyOf`) was told for certain. */
export function wasTold({ items }: Told, key: string): boolean {
  const facts = items.get(key);
  return facts !== undefined && FACTS.some((fact) => facts[fact] !== null);
}

/** The items on the bill, each by its line, in the bill's order. */
export function itemsOnBill(view: BasketFacts): readonly LineFacts[] {
  const lines = linesOnBill(view);
  return lines.filter(
    ({ item }, at) => lines.findIndex((other) => sameItem(other.item, item)) === at,
  );
}

/** What can be said of a line now; a part that cannot be said is null. */
function sayable(view: BasketFacts, line: LineFacts): ToldItem {
  const { quantity, linePricePaise, discountPaise } = line;
  return {
    quantity: toQuantity(quantity).ok ? quantity : null,
    linePricePaise: linePriceParts(view, line) === null ? null : linePricePaise,
    discountPaise: view.discountsComplete && isPaise(discountPaise) ? discountPaise : null,
  };
}

/** Of an item that is off the bill nothing is told but that. */
const OFF_THE_BILL: ToldItem = Object.freeze({
  quantity: 0,
  linePricePaise: null,
  discountPaise: null,
});

/** None of the facts that are read of an item. */
const NONE_TOLD: ToldItem = Object.freeze({
  quantity: null,
  linePricePaise: null,
  discountPaise: null,
});

/** Whether a line on the bill has something that was not told, or was told otherwise, or may have been. */
function differs(now: ToldItem, told: ToldOf | undefined): boolean {
  if (told === undefined) return true;
  const { doubtful } = told;
  return FACTS.some(
    (fact) => now[fact] !== null && (now[fact] !== told[fact] || doubtful.includes(fact)),
  );
}

/**
 * What is left to tell of the items: those on the bill in the bill's order, then those that the
 * shopper has heard of and that are not on it. An item that came and went before anything was said of
 * it is not named.
 */
export function leftToTell(view: BasketFacts, told: Told): readonly ReadingChange[] {
  const lines = itemsOnBill(view);
  const here = lines
    .filter((line) => differs(sayable(view, line), told.items.get(keyOf(line.item))))
    .map((line): ReadingChange => {
      const before = told.items.get(keyOf(line.item));
      // With neither its quantity nor its price told, the item is told as it is the first time.
      const known = before?.quantity != null || before?.linePricePaise != null;
      return { item: line.item, told: known && before !== undefined ? before : null, line };
    });
  const onBill = new Set(lines.map(({ item }) => keyOf(item)));
  const gone = [...told.items]
    .filter(([key]) => !onBill.has(key))
    .filter(([, { quantity, doubtful }]) => quantity !== 0 || doubtful.includes('quantity'))
    .map(([, before]): ReadingChange => ({ item: before.item, told: before, line: null }));
  return [...here, ...gone];
}

/**
 * Where a yes to "Shall I go on?" goes on, as a place among the bill's lines from which the whole bill
 * is read out (`controller/open-answers.ts`): the first item that nothing was told of. To one that was
 * told and has changed since it does not go back, as every line from there on would be said twice: that
 * one is told as a change. With only such changes left it is the end of the lines, where the total is.
 * Null when nothing is left to tell.
 */
export function placeToGoOn(view: BasketFacts, so: Told): number | null {
  const left = leftToTell(view, so);
  const isNew = new Set(left.filter(({ told }) => told === null).map(({ item }) => keyOf(item)));
  const lines = linesOnBill(view);
  const place = lines.findIndex(({ item }) => isNew.has(keyOf(item)));
  if (place !== -1) return place;
  return left.length === 0 ? null : lines.length;
}

export const totalNow = (view: BasketFacts): SayableTotal =>
  totalSentence(view) === null ? 'unavailable' : view.totalPaise;

/** Whether the total is left to tell. An empty bill that nothing was ever told of has none to tell. */
export function totalLeft(view: BasketFacts, { items, total, totalDoubtful }: Told): boolean {
  if (totalDoubtful) return true;
  if (total === null) return items.size > 0 || itemsOnBill(view).length > 0;
  return total !== totalNow(view);
}

/** The lines whose item has an offer of the store that is not on the bill yet and was not told. */
export function offersLeft(view: BasketFacts, told: Told): readonly LineFacts[] {
  if (!view.discountsComplete) return [];
  return itemsOnBill(view).filter(
    (line) => offerOn(view, line).kind === 'waiting' && !told.offers.has(keyOf(line.item)),
  );
}

/* ------------------------------------------------------------------------------------------ *
 * What a line tells
 * ------------------------------------------------------------------------------------------ */

const withItem = (
  told: Told,
  item: SpokenItem,
  now: ToldItem,
  doubtful: readonly Fact[] = [],
): Told => {
  const { quantity, linePricePaise, discountPaise } = now;
  const items = new Map(told.items);
  items.set(keyOf(item), { item, quantity, linePricePaise, discountPaise, doubtful });
  return { ...told, items };
};

/**
 * A line that names an item on the bill and none of the facts that are read of it, as the question of
 * a request does. Those that were not told are left to tell, and that the item was taken off, once it
 * is, also when that was told before: whoever hears of it now takes it to be on the bill again.
 */
export function naming(item: SpokenItem): Telling {
  return (told) => {
    const before = told.items.get(keyOf(item));
    const known = before !== undefined && before.quantity !== 0;
    return known ? told : withItem(told, item, NONE_TOLD, before?.doubtful);
  };
}

const withOffers = (told: Told, lines: readonly LineFacts[]): Told =>
  lines.length === 0
    ? told
    : { ...told, offers: new Set([...told.offers, ...lines.map(({ item }) => keyOf(item))]) };

/** The line that an item has on the bill now; undefined when it is off the bill. */
const lineOf = (view: BasketFacts, item: ItemKey): LineFacts | undefined =>
  itemsOnBill(view).find((line) => sameItem(line.item, item));

const nowOf = (view: BasketFacts, item: ItemKey): ToldItem => {
  const line = lineOf(view, item);
  return line === undefined ? OFF_THE_BILL : sayable(view, line);
};

/**
 * A line of the reading about these items. It tells all that can be said of each, so nothing of them
 * is left after it, whatever its words are.
 */
export function tellingItems(view: BasketFacts, items: readonly SpokenItem[]): Telling {
  const now = items.map((item) => ({ item, facts: nowOf(view, item) }));
  return (told) => now.reduce((so, { item, facts }) => withItem(so, item, facts), told);
}

const withTotal = (told: Told, total: SayableTotal): Told => ({
  ...told,
  total,
  totalDoubtful: false,
});

/** A line of the reading with the total, and with the offers for these lines. */
export function tellingTotal(view: BasketFacts, offers: readonly LineFacts[]): Telling {
  const total = totalNow(view);
  return (told) => withOffers(withTotal(told, total), offers);
}

/** The whole bill: also what was told to be on it and is not. */
export function tellingBill(view: BasketFacts): Telling {
  const lines = itemsOnBill(view).map(({ item }) => item);
  return (told) => {
    const before = [...told.items.values()].map(({ item }) => item);
    return tellingItems(view, [...lines, ...before])(told);
  };
}

/** These facts of an item that a line names, as they are now, beside what was told of it. */
const withFacts = (
  told: Told,
  view: BasketFacts,
  item: SpokenItem,
  facts: readonly Fact[],
): Told => {
  const now = nowOf(view, item);
  if (now.quantity === 0) return withItem(told, item, OFF_THE_BILL);
  const named = naming(item)(told);
  const before = named.items.get(keyOf(item));
  const said = (fact: Fact): number | null =>
    facts.includes(fact) ? now[fact] : (before?.[fact] ?? null);
  const known = {
    quantity: said('quantity'),
    linePricePaise: said('linePricePaise'),
    discountPaise: said('discountPaise'),
  };
  const doubtful = before?.doubtful.filter((fact) => !facts.includes(fact));
  return withItem(named, item, known, doubtful);
};

/**
 * These facts of the items that the shopper takes to be on the bill, and that are on it: an answer
 * about all items tells something of each of them, also of one that it does not name.
 */
const withKnown = (told: Told, view: BasketFacts, facts: readonly Fact[]): Told =>
  [...told.items.values()]
    .filter(({ item, quantity }) => quantity !== 0 && lineOf(view, item) !== undefined)
    .reduce((so, { item }) => withFacts(so, view, item, facts), told);

const waitingOffer = (view: BasketFacts, line: LineFacts): boolean =>
  view.discountsComplete && offerOn(view, line).kind === 'waiting';

/** The answer to a question about one line. */
function toldOfLine(told: Told, view: BasketFacts, { field, lineId }: Question): Told {
  const asked = lineId === undefined ? undefined : lineIn(view, lineId);
  if (asked === undefined) return told;
  const { item } = asked;
  const line = lineOnBill(view, asked);
  // Whatever was asked, the words then say that the item is off the bill.
  if (line === undefined) return withItem(told, item, OFF_THE_BILL);
  switch (field) {
    case 'quantity':
      return withFacts(told, view, item, ['quantity']);
    case 'linePrice':
      return withFacts(told, view, item, FACTS);
    case 'discount':
      return withOffers(
        withFacts(told, view, item, ['discountPaise']),
        waitingOffer(view, line) ? [line] : [],
      );
    default:
      // Its size, or the price of one.
      return naming(item)(told);
  }
}

/** The answer to which discounts there are: those on the bill, and the offers that are not. */
function toldOfDiscounts(told: Told, view: BasketFacts): Told {
  const lines = itemsOnBill(view);
  const named = lines.filter(
    (line) => line.discountPaise !== 0 || ['waiting', 'blocked'].includes(offerOn(view, line).kind),
  );
  const known = withKnown(told, view, ['discountPaise']);
  const all = named.reduce((so, { item }) => withFacts(so, view, item, ['discountPaise']), known);
  return withOffers(
    all,
    lines.filter((line) => waitingOffer(view, line)),
  );
}

/** The answer to what is on the bill more than once, or that nothing is on it at all. */
function toldOfRepeats(told: Told, view: BasketFacts): Told {
  const lines = itemsOnBill(view);
  if (lines.length === 0) return tellingBill(view)(told);
  const repeated = lines.filter(({ quantity }) => quantity > 1);
  return repeated.length === 0
    ? withKnown(told, view, ['quantity'])
    : repeated.reduce((so, { item }) => withFacts(so, view, item, ['quantity']), told);
}

/** The answer to what changed last, which names what each of those writes changed. */
function toldOfChanges(told: Told, view: BasketFacts): Told {
  return view.changes.slice(-MAX_LATEST_CHANGES).reduce((so, { before, after }) => {
    if ((before?.quantity ?? 0) !== after.quantity) {
      return withFacts(so, view, after.item, ['quantity']);
    }
    return before?.discountPaise === after.discountPaise
      ? so
      : withFacts(so, view, after.item, ['discountPaise']);
  }, told);
}

function toldOfQuestion(told: Told, view: BasketFacts, question: Question): Told {
  if (question.lineId !== undefined) return toldOfLine(told, view, question);
  switch (question.field) {
    case 'total':
      return withTotal(told, totalNow(view));
    case 'discount':
      return toldOfDiscounts(told, view);
    case 'repeats':
      return toldOfRepeats(told, view);
    case 'changes':
      return toldOfChanges(told, view);
    default:
      return told;
  }
}

/**
 * Any other line of the call, by the facts its words state (`Utterance.states`), worded from this
 * view. A fact that the words only rest on (`Question.unnamed`) was not told.
 *
 * `write`: the line tells a register write, as the outcome of a request, a correction or an alert
 * does. One write gets one announcement, and a price follows from the count and the discount: after
 * "Your bill now shows one packet." nobody who knew the price of the line before has to be told the
 * new one. It counts as told with such a line once both are known as they are now. A discount that
 * changed by another write is no part of that: it is left to tell, and the price with it. So is a
 * price that was never told. But while the price cannot be said, an item that came with the write has
 * nothing left once its count was told and no discount is on it.
 */
export function tellingStated(
  view: BasketFacts,
  states: readonly Question[],
  write: boolean,
): Telling {
  const said = states.filter(({ unnamed }) => unnamed !== true);
  if (said.length === 0) return TELLS_NOTHING;
  return (told) => {
    const after = said.reduce((so, question) => toldOfQuestion(so, view, question), told);
    if (!write) return after;
    const named = said.flatMap(({ lineId }) => {
      const line = lineId === undefined ? undefined : lineIn(view, lineId);
      return line === undefined ? [] : [line.item];
    });
    return named.reduce((so, item) => {
      const before = so.items.get(keyOf(item));
      const now = nowOf(view, item);
      if (priceFollows(before, now)) return withFacts(so, view, item, ['linePricePaise']);
      return onlyNoDiscountLeft(before, now) ? withFacts(so, view, item, ['discountPaise']) : so;
    }, after);
  };
}

/** Whether all that is left to tell is that an item whose price cannot be said has no discount. */
function onlyNoDiscountLeft(told: ToldOf | undefined, now: ToldItem): boolean {
  if (told === undefined || now.linePricePaise !== null || now.discountPaise !== 0) return false;
  const { quantity, discountPaise, doubtful } = told;
  return quantity === now.quantity && discountPaise === null && doubtful.length === 0;
}

/** Whether someone who was told this can tell the price that the line has now. */
function priceFollows(told: ToldOf | undefined, now: ToldItem): boolean {
  if (told === undefined || told.linePricePaise === null) return false;
  return (['quantity', 'discountPaise'] as const).every(
    (fact) => told[fact] === now[fact] && !told.doubtful.includes(fact),
  );
}

/**
 * What is left of a line that was cut off, or that the platform refused: it has told nothing for
 * certain, and every fact that it gave otherwise than was told before is in doubt.
 */
export function doubting(telling: Telling): Telling {
  return (told) => {
    const after = telling(told);
    const doubted = [...after.items].map(([key, given]): [string, ToldOf] => {
      const before = told.items.get(key) ?? { ...NONE_TOLD, item: given.item, doubtful: [] };
      const doubtful = FACTS.filter(
        (fact) =>
          given[fact] !== before[fact] ||
          given.doubtful.includes(fact) ||
          before.doubtful.includes(fact),
      );
      return [key, { ...before, doubtful }];
    });
    return {
      ...told,
      items: new Map([...told.items, ...doubted]),
      totalDoubtful: told.totalDoubtful || after.totalDoubtful || after.total !== told.total,
    };
  };
}
