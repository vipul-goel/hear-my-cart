import { describe, expect, it } from 'vitest';

import type { BasketFacts } from '../../../services/facade.js';
import {
  SKU,
  line,
  nineLineView,
  sampleLines,
  sampleView,
  view,
} from '../../templates/query/test-support.js';
import {
  NOTHING_SCANNED,
  openingLine,
  readingTotal,
  readingWords,
} from '../../templates/reading/index.js';
import {
  NOTHING_TOLD,
  TELLS_NOTHING,
  itemsOnBill,
  leftToTell,
  offersLeft,
  tellingBill,
  tellingItems,
  type Told,
} from './ledger.js';
import { jobAgain, placeLeft, wordsOf, type Job } from './lines.js';

/*
 * The lines of the reading and their words (docs/FEATURES.md, F03). The words themselves are those of
 * `templates/reading`, tested there; here it is which of them a line takes, what it tells, and what
 * is said when it is asked for again.
 */

const { coffee, rice, bread, tea } = SKU;
const OPTIONS = { mayOffer: true, afterTotal: 'You can ask me anything.' } as const;
const ALL_BUT_COFFEE = view({
  lines: [line(rice), line(bread), line(tea)],
  removed: [line(coffee, { quantity: 0 })],
});

const leftIn = (bill: BasketFacts, told: Told): string[] =>
  leftToTell(bill, told).map(({ item }) => item.sku);

const opening = (bill: BasketFacts, count: number, asks = false): Job => ({
  kind: 'opening',
  lines: itemsOnBill(bill).slice(0, count),
  asks,
});

const changes = (bill: BasketFacts, told = NOTHING_TOLD): Job => ({
  kind: 'items',
  changes: leftToTell(bill, told),
});

describe('[F03] the words of a line and what it tells', () => {
  it('[F03] nothing on the bill: that nothing is scanned yet, and that its total is known', () => {
    const { text, states, telling } = wordsOf(view(), { kind: 'empty' }, OPTIONS);
    expect(text).toBe(NOTHING_SCANNED);
    expect(states).toEqual([]);
    expect(telling(NOTHING_TOLD).total).toBe(0);
  });

  it('[F03] the opening: these lines, as the whole bill is read out', () => {
    const bill = sampleView();
    const { telling, ...words } = wordsOf(bill, opening(bill, 3), OPTIONS);
    expect(words).toEqual(openingLine(bill, sampleLines().slice(0, 3)));
    expect(words.text).toBe(
      'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.',
    );
    expect(leftIn(bill, telling(NOTHING_TOLD))).toEqual([tea]);
  });

  it('[F03] what is left to tell, in the words of the changes', () => {
    const bill = sampleView();
    const job = changes(bill);
    const { telling, ...words } = wordsOf(bill, job, OPTIONS);
    expect(words).toEqual(readingWords(bill, leftToTell(bill, NOTHING_TOLD)));
    expect(leftIn(bill, telling(NOTHING_TOLD))).toEqual([]);
  });

  it('[F03] the total with the offers, and that the cashier can be asked while that is so', () => {
    const bill = sampleView();
    const offers = offersLeft(bill, NOTHING_TOLD);
    for (const mayOffer of [true, false]) {
      const { telling, ...words } = wordsOf(
        bill,
        { kind: 'total', offers },
        { ...OPTIONS, mayOffer },
      );
      expect(words).toEqual(readingTotal(bill, offers, mayOffer));
      expect(telling(NOTHING_TOLD)).toMatchObject({ total: 114_000 });
      expect(offersLeft(bill, telling(NOTHING_TOLD))).toEqual([]);
    }
  });

  it('[F03] what follows a total tells nothing of the bill', () => {
    const { text, states, telling } = wordsOf(sampleView(), { kind: 'afterTotal' }, OPTIONS);
    expect({ text, states }).toEqual({ text: OPTIONS.afterTotal, states: [] });
    expect(telling(NOTHING_TOLD)).toBe(NOTHING_TOLD);
  });
});

describe('[F03] a line said again', () => {
  const again = (bill: BasketFacts, job: Job, told = NOTHING_TOLD): string =>
    wordsOf(bill, jobAgain(bill, job, told, 4), OPTIONS).text;

  it('[F03] an opening line: the same items, as they are now', () => {
    const now = view({ lines: [line(coffee, { quantity: 3 }), line(rice), line(bread)] });
    expect(again(now, opening(sampleView(), 2))).toBe(
      'Instant coffee, three packets, seven hundred twenty rupees. Rice, one bag, four hundred rupees.',
    );
  });

  it('[F03] an opening line with an item that was taken off names it as that', () => {
    expect(again(ALL_BUT_COFFEE, opening(sampleView(), 2))).toBe(
      'Rice, four hundred rupees, but instant coffee was taken off your bill.',
    );
  });

  it('[F03] a changed item: the same item, from the bill as it is now', () => {
    const told = tellingItems(sampleView(), [line(coffee).item])(NOTHING_TOLD);
    const three = sampleView({ lines: [line(coffee, { quantity: 3 })] });
    const job: Job = { kind: 'items', changes: leftToTell(three, told).slice(0, 1) };
    expect(wordsOf(three, job, OPTIONS).text).toBe(
      'Instant coffee again. Three packets now, seven hundred twenty rupees.',
    );
    const four = sampleView({ lines: [line(coffee, { quantity: 4 })] });
    expect(again(four, job)).toBe('Instant coffee. Four packets now, nine hundred sixty rupees.');
    expect(again(ALL_BUT_COFFEE, job)).toBe('Instant coffee was taken off your bill.');
  });

  it('[F03] the total as it is now, without an offer that is on the bill by now', () => {
    const job: Job = { kind: 'total', offers: offersLeft(sampleView(), NOTHING_TOLD) };
    const now = view({ lines: [line(rice, { discountPaise: 4_000 })] });
    expect(again(now, job)).toBe('Your current total is three hundred sixty rupees.');
    // It was not said then, so it is left to tell once the discount is off the bill again.
    const { telling } = wordsOf(now, jobAgain(now, job, NOTHING_TOLD, 4), OPTIONS);
    const left = offersLeft(view({ lines: [line(rice)] }), telling(NOTHING_TOLD));
    expect(left.map(({ item }) => item.sku)).toEqual([rice]);
  });

  it('[F03] "Nothing is scanned yet." only while that is so', () => {
    expect(again(view(), { kind: 'empty' })).toBe(NOTHING_SCANNED);
    expect(again(view({ lines: [line(rice)] }), { kind: 'empty' })).toBe(
      'Rice, five kilos, four hundred rupees.',
    );
    // Everything on the bill was told since: then the total is what there is to say.
    const bill = view({ lines: [line(tea)] });
    expect(again(bill, { kind: 'empty' }, tellingBill(bill)(NOTHING_TOLD))).toBe(
      'Your current total is one hundred sixty rupees.',
    );
  });

  it('[F03] more items than one sentence takes: the first of them', () => {
    const bill = nineLineView();
    const job = jobAgain(bill, { kind: 'empty' }, NOTHING_TOLD, 4);
    expect(job).toMatchObject({ kind: 'items' });
    expect(job.kind === 'items' ? job.changes : []).toHaveLength(4);
  });

  it('[F03] what followed the total is itself again', () => {
    expect(again(sampleView(), { kind: 'afterTotal' })).toBe(OPTIONS.afterTotal);
  });
});

describe('[F03] where a yes goes on with the bill', () => {
  it('[F03] the first line of the bill with something left to tell', () => {
    const bill = nineLineView();
    expect(placeLeft(bill, NOTHING_TOLD)).toBe(0);
    const six = itemsOnBill(bill).slice(0, 6);
    const told = tellingItems(
      bill,
      six.map(({ item }) => item),
    )(NOTHING_TOLD);
    expect(placeLeft(bill, told)).toBe(6);
    expect(placeLeft(bill, tellingBill(bill)(told))).toBeNull();
  });

  it('[F03] nowhere for an item that is off the bill', () => {
    const told = tellingItems(sampleView(), [line(coffee).item])(NOTHING_TOLD);
    const rest = tellingItems(ALL_BUT_COFFEE, [line(rice).item, line(bread).item, line(tea).item]);
    expect(leftIn(ALL_BUT_COFFEE, rest(told))).toEqual([coffee]);
    expect(placeLeft(ALL_BUT_COFFEE, rest(told))).toBeNull();
  });
});

describe('[F03] a telling is made as the line is worded', () => {
  it('[F03] so it tells the bill the words came from, and not a later one', () => {
    const before = view({ lines: [line(coffee)] });
    const after = view({ lines: [line(coffee, { quantity: 2 })] });
    const { telling } = wordsOf(before, changes(before), OPTIONS);
    expect(leftIn(after, telling(NOTHING_TOLD))).toEqual([coffee]);
    expect(TELLS_NOTHING(NOTHING_TOLD)).toBe(NOTHING_TOLD);
  });
});
