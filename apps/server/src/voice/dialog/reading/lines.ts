import type { BasketFacts, LineFacts } from '../../../services/facade.js';
import { linesOnBill } from '../../templates/query/bill.js';
import { sameItem } from '../../templates/query/offers.js';
import {
  NOTHING_NEW,
  NOTHING_SCANNED,
  openingLine,
  readingTotal,
  readingWords,
  type ReadingChange,
  type ReadingWords,
} from '../../templates/reading/index.js';
import {
  TELLS_NOTHING,
  itemsOnBill,
  keyOf,
  leftToTell,
  offersLeft,
  tellingItems,
  tellingTotal,
  type Telling,
  type Told,
} from './ledger.js';

/*
 * The lines of the reading of the bill, and the words of each from a bill (`templates/reading`), with
 * what they tell of it (`ledger.ts`). Pure: `index.ts` decides which line is said, and when.
 *
 * A line names what it is about and never how that stands: it is worded as it is sent, from the bill
 * as it is then, and again so when the caller asks to hear it once more.
 */

/** One line of the reading: what it is to say. */
export type Job =
  /** Nothing is on the bill yet. */
  | { readonly kind: 'empty' }
  /** Lines of the opening; `asks`: it ends with the question whether to go on. */
  | { readonly kind: 'opening'; readonly lines: readonly LineFacts[]; readonly asks: boolean }
  /** What differs from what was told. */
  | { readonly kind: 'items'; readonly changes: readonly ReadingChange[] }
  /** The total, and the offers for these lines. */
  | { readonly kind: 'total'; readonly offers: readonly LineFacts[] }
  /**
   * What the caller asked to hear that was not told yet: these changes, and after the last of them the
   * total with the offers for these lines. `more`: other changes follow in a line after this one, and
   * the total after those.
   */
  | {
      readonly kind: 'left';
      readonly changes: readonly ReadingChange[];
      readonly offers: readonly LineFacts[];
      readonly more: boolean;
    }
  /** What is said once after a total (`ReadingOptions.afterFirstTotal`). */
  | { readonly kind: 'afterTotal' };

/** The words of a line, with what they state and tell. */
export interface Worded extends ReadingWords {
  readonly telling: Telling;
}

export interface WordingOptions {
  /** Whether the words may say that the cashier can be asked for an offer. */
  readonly mayOffer: boolean;
  /** The words of `afterTotal`. */
  readonly afterTotal: string;
}

/** The line for what was not told yet by `so`, at most `atOnce` items of it. */
export function leftJob(
  view: BasketFacts,
  so: Told,
  atOnce: number,
): Extract<Job, { kind: 'left' }> {
  const left = leftToTell(view, so);
  return {
    kind: 'left',
    changes: left.slice(0, atOnce),
    offers: offersLeft(view, so),
    more: left.length > atOnce,
  };
}

/** The words of a line from this bill, without the question that an opening line may end with. */
export function wordsOf(view: BasketFacts, job: Job, options: WordingOptions): Worded {
  switch (job.kind) {
    case 'empty':
      return { text: NOTHING_SCANNED, states: [], telling: tellingTotal(view, []) };
    case 'opening': {
      const items = job.lines.map(({ item }) => item);
      return { ...openingLine(view, job.lines), telling: tellingItems(view, items) };
    }
    case 'items': {
      const items = job.changes.map(({ item }) => item);
      return { ...readingWords(view, job.changes), telling: tellingItems(view, items) };
    }
    case 'total': {
      const words = readingTotal(view, job.offers, options.mayOffer);
      // The words leave out an offer that is on the bill by now, and it may come off the bill again.
      const said = job.offers.filter(({ lineId }) =>
        words.states.some((fact) => fact.lineId === lineId),
      );
      return { ...words, telling: tellingTotal(view, said) };
    }
    case 'left': {
      const { changes, offers, more } = job;
      const items = wordsOf(view, { kind: 'items', changes }, options);
      if (more) return items;
      const total = wordsOf(view, { kind: 'total', offers }, options);
      // Of an empty bill the total says that there are no items.
      const nothing = changes.length + offers.length === 0 && itemsOnBill(view).length > 0;
      return {
        text: [nothing ? NOTHING_NEW : items.text, total.text].filter(Boolean).join(' '),
        states: [...items.states, ...total.states],
        telling: (so) => total.telling(items.telling(so)),
      };
    }
    case 'afterTotal':
      return { text: options.afterTotal, states: [], telling: TELLS_NOTHING };
  }
}

/** An item with its line on the bill now, for a line that is said again. */
const asNow = (view: BasketFacts, { item, told }: ReadingChange): ReadingChange => ({
  item,
  told,
  line: itemsOnBill(view).find((line) => sameItem(line.item, item)) ?? null,
});

/**
 * The line to say when this one is asked for again: about the same items, or the total, from the bill
 * as it is now. After "Nothing is scanned yet." it is what is left to tell (`left`), at most
 * `atOnce` items of it, or the total, once something is on the bill. So it is after "Nothing is new on
 * your bill.", once something is new.
 */
export function jobAgain(view: BasketFacts, job: Job, so: Told, atOnce: number): Job {
  switch (job.kind) {
    case 'opening': {
      const changes = job.lines.map(({ item }) => asNow(view, { item, told: null, line: null }));
      const lines = changes.flatMap(({ line }) => (line === null ? [] : [line]));
      // An item that was taken off has no line to read out, so the words are those of a change.
      return lines.length === changes.length ? { ...job, lines } : { kind: 'items', changes };
    }
    case 'items':
      return { kind: 'items', changes: job.changes.map((change) => asNow(view, change)) };
    case 'empty': {
      if (itemsOnBill(view).length === 0) return job;
      const changes = leftToTell(view, so).slice(0, atOnce);
      return changes.length > 0 ? { kind: 'items', changes } : { kind: 'total', offers: [] };
    }
    case 'left': {
      if (job.changes.length > 0) {
        return { ...job, changes: job.changes.map((change) => asNow(view, change)) };
      }
      const left = leftJob(view, so, atOnce);
      return left.changes.length > 0 ? left : job;
    }
    default:
      return job;
  }
}

/**
 * The place among the bill's lines of the first with something left to tell, as the whole bill is
 * read out from it (`controller/open-answers.ts`); null when nothing on the bill is left to tell.
 */
export function placeLeft(view: BasketFacts, so: Told): number | null {
  const left = new Set(leftToTell(view, so).map(({ item }) => keyOf(item)));
  const place = linesOnBill(view).findIndex(({ item }) => left.has(keyOf(item)));
  return place === -1 ? null : place;
}
