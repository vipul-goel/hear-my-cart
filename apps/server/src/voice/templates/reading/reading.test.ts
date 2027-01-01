import { toPaise } from '@hear-my-cart/domain/money';
import { describe, expect, it } from 'vitest';

import type { BasketFacts, BasketView, LineFacts } from '../../../services/facade.js';
import { statedFrom } from '../../session/facts/stated.js';
import { estimatedSpeakingMs } from '../../session/speaking-time.js';
import { amountInWords } from '../amount.js';
import { reviewTotalWords } from '../outcomes/index.js';
import { billWords, lineWords } from '../query/index.js';
import {
  AMOUNT_SAID,
  OPEN_BILLS,
  SKU,
  UNAVAILABLE,
  item,
  line,
  lineIdOf,
  nineLineView,
  reducedView,
  sampleLines,
  sampleView,
  sizeLabel,
  storeItem,
  view,
} from '../query/test-support.js';
import { countInWords, sumInWords } from '../query/words.js';
import {
  BILL_LOST_WHILE_ASKED,
  HEARD_ANYWAY,
  HOW_TO_CHANGE,
  NOTHING_NEW,
  NOTHING_SCANNED,
  READING_ITEMS,
  READING_NOTHING,
  READING_TOTALS,
  READ_EVERY_ITEM,
  openingLine,
  readingTotal,
  readingWords,
  readyWords,
  type ReadingChange,
  type ReadingWords,
  type ToldItem,
} from './index.js';
import { measureInWords } from './size.js';

/*
 * The words of the reading of the bill: the exact sentences for the items of the demo store, and
 * what holds for the words of any bill, whatever was told of it before.
 */

/** What a line that says all of these tells. */
const toldOf = ({ quantity, linePricePaise, discountPaise }: LineFacts): ToldItem => ({
  quantity,
  linePricePaise,
  discountPaise,
});

/** An item that is `now` on the bill, and `before` as it was last told; null for never. */
const changed = (before: LineFacts | null, now: LineFacts): ReadingChange => ({
  item: now.item,
  told: before === null ? null : toldOf(before),
  line: now.quantity === 0 ? null : now,
});

/** The bill with these changes on it, and what is read of them. */
function reading(
  changes: readonly ReadingChange[],
  parts: Parameters<typeof view>[0] = {},
): ReadingWords {
  const lines = changes.flatMap(({ line: now }) => (now === null ? [] : [now]));
  const removed = changes
    .filter(({ line: now }) => now === null)
    .map(({ item: { sku } }) => line(sku, { quantity: 0 }));
  return readingWords(view({ lines, removed, ...parts }), changes);
}

const said = (before: LineFacts | null, now: LineFacts, parts?: Parameters<typeof view>[0]) =>
  reading([changed(before, now)], parts).text;

const { coffee, rice, bread, tea } = SKU;
const linePrice = (sku: string) => ({ field: 'linePrice', lineId: lineIdOf(sku) }) as const;
const quantityOf = (sku: string) => ({ field: 'quantity', lineId: lineIdOf(sku) }) as const;
const discountOf = (sku: string) => ({ field: 'discount', lineId: lineIdOf(sku) }) as const;
const sizeFact = (sku: string) => ({ field: 'size', lineId: lineIdOf(sku) }) as const;
const TOTAL = { field: 'total' } as const;

describe('[F03] one item read as it is scanned', () => {
  it('[F03] the first scan: name, size and price', () => {
    expect(reading([changed(null, line(rice))])).toEqual({
      text: 'Rice, five kilos, four hundred rupees.',
      states: [sizeFact(rice), linePrice(rice)],
    });
    expect(said(null, line(coffee))).toBe(
      'Instant coffee, two hundred grams, two hundred forty rupees.',
    );
    expect(said(null, line(bread))).toBe('Bread, four hundred grams, one hundred rupees.');
    expect(said(null, line(tea))).toBe('Tea, two hundred fifty grams, one hundred sixty rupees.');
  });

  it('[F03] nothing told in any part is a first scan too', () => {
    const nothing = { quantity: null, linePricePaise: null, discountPaise: null };
    const now = line(rice);
    expect(reading([{ item: now.item, told: nothing, line: now }])).toEqual(
      reading([changed(null, now)]),
    );
  });

  it('[F03] more than one from the start: how many, of which size, and the line price', () => {
    expect(said(null, line(coffee, { quantity: 2 }))).toBe(
      'Instant coffee, two packets of two hundred grams, four hundred eighty rupees.',
    );
    expect(said(null, line(rice, { quantity: 99 }))).toBe(
      'Rice, ninety nine bags of five kilos, thirty nine thousand six hundred rupees.',
    );
  });

  it('[F03] a first scan with a discount on it already names it', () => {
    expect(said(null, line(rice, { discountPaise: 4_000 }))).toBe(
      'Rice, five kilos, three hundred sixty rupees, after a discount of forty rupees.',
    );
  });

  it('[F03] a size label that is no number with a known unit is said as the label with its unit', () => {
    const odd = item(bread, { size: sizeLabel('family size') });
    expect(said(null, line(bread, { item: odd }))).toBe(
      'Bread, a family size loaf, one hundred rupees.',
    );
    expect(said(null, line(bread, { item: odd, quantity: 2 }))).toBe(
      'Bread, a family size loaf, two loaves, two hundred rupees.',
    );
    const blank = item(bread, { size: sizeLabel(' ') });
    expect(reading([changed(null, line(bread, { item: blank }))])).toEqual({
      text: 'Bread, a loaf, one hundred rupees.',
      states: [linePrice(bread)],
    });
    expect(said(null, line(bread, { item: blank, quantity: 2 }))).toBe(
      'Bread, two loaves, two hundred rupees.',
    );
  });

  it('[F03] sizes in words', () => {
    const sizes = {
      '1 kg': 'one kilo',
      '5kg': 'five kilos',
      '1 g': 'one gram',
      '1000 g': 'one thousand grams',
      '750 ml': 'seven hundred fifty millilitres',
      '1 L': 'one litre',
      '1.5 l': 'one point five litres',
      '0.25 kg': 'zero point two five kilos',
      '6 x 100 g': null,
      '500': null,
      '12 pack': null,
      '123456 g': null,
      '-5 g': null,
    };
    for (const [label, words] of Object.entries(sizes)) {
      expect(measureInWords({ size: sizeLabel(label) }), label).toBe(words);
    }
  });

  it('[F03] one more: again, how many now, and what they cost', () => {
    expect(reading([changed(line(coffee), line(coffee, { quantity: 2 }))])).toEqual({
      text: 'Instant coffee again. Two packets now, four hundred eighty rupees.',
      states: [linePrice(coffee)],
    });
  });

  it('[F03] a jump by more than one, without again', () => {
    expect(said(line(coffee), line(coffee, { quantity: 4 }))).toBe(
      'Instant coffee. Four packets now, nine hundred sixty rupees.',
    );
  });

  it('[F03] fewer: what is left and what it costs', () => {
    expect(said(line(coffee, { quantity: 2 }), line(coffee))).toBe(
      'Instant coffee. One packet left on your bill, two hundred forty rupees.',
    );
  });

  it('[F03] taken off the bill, and back on it after that was told', () => {
    const none = line(bread, { quantity: 0 });
    expect(reading([changed(line(bread), none)])).toEqual({
      text: 'Bread was taken off your bill.',
      states: [quantityOf(bread)],
    });
    expect(said(none, line(bread))).toBe('Bread again. One loaf now, one hundred rupees.');
    expect(said(none, line(bread, { quantity: 2 }))).toBe(
      'Bread. Two loaves now, two hundred rupees.',
    );
    // The discount told of the line that was taken off is not one that the new line lost.
    const now = line(rice);
    const told = { quantity: 0, linePricePaise: 36_000, discountPaise: 4_000 };
    expect(reading([{ item: now.item, told, line: now }]).text).toBe(
      'Rice again. One bag now, four hundred rupees.',
    );
  });

  it('[F03] an item off the bill that the bill has no line of is told as not on it, with no fact', () => {
    const change = { item: item(bread), told: toldOf(line(bread)), line: null };
    expect(readingWords(view(), [change])).toEqual({
      text: 'Bread is not on your bill.',
      states: [],
    });
  });

  it('[F03] a discount put on, changed and taken off, each with what the line costs now', () => {
    const reduced = line(rice, { discountPaise: 4_000 });
    expect(reading([changed(line(rice), reduced)])).toEqual({
      text: 'Rice now has a discount of forty rupees. It costs three hundred sixty rupees now.',
      states: [linePrice(rice)],
    });
    expect(said(reduced, line(rice, { discountPaise: 2_050 }))).toBe(
      'Rice now has a discount of twenty rupees and fifty paise. It costs three hundred seventy nine rupees and fifty paise now.',
    );
    expect(said(reduced, line(rice))).toBe(
      'Rice no longer has a discount. It costs four hundred rupees now.',
    );
    expect(
      said(line(coffee, { quantity: 2 }), line(coffee, { quantity: 2, discountPaise: 1_000 })),
    ).toBe(
      'Instant coffee now has a discount of ten rupees. Two packets cost four hundred seventy rupees now.',
    );
  });

  it('[F03] a quantity and a discount changed at once are both told', () => {
    expect(said(line(rice), line(rice, { quantity: 2, discountPaise: 4_000 }))).toBe(
      'Rice again. Two bags now, seven hundred sixty rupees, after a discount of forty rupees.',
    );
    expect(said(line(rice, { quantity: 2, discountPaise: 4_000 }), line(rice))).toBe(
      'Rice no longer has a discount. One bag left on your bill, four hundred rupees.',
    );
  });

  it('[F03] a part that was never told is told with the whole line', () => {
    const now = line(rice);
    const told = { quantity: 1, linePricePaise: null, discountPaise: null };
    const bill = view({ lines: [now] });
    expect(readingWords(bill, [{ item: now.item, told, line: now }]).text).toBe(
      lineWords(bill, now),
    );
    const other = { quantity: 1, linePricePaise: 39_000, discountPaise: 0 };
    expect(readingWords(bill, [{ item: now.item, told: other, line: now }]).text).toBe(
      'Rice. One bag now, four hundred rupees.',
    );
  });

  it('[F03] prices incomplete: no price, and still every count and every known discount', () => {
    const parts = { pricesComplete: false };
    expect(reading([changed(null, line(rice))], parts)).toEqual({
      text: 'Rice, five kilos, price unavailable.',
      states: [sizeFact(rice), quantityOf(rice)],
    });
    expect(said(line(coffee), line(coffee, { quantity: 2 }), parts)).toBe(
      'Instant coffee again. Two packets now, price unavailable.',
    );
    expect(reading([changed(line(rice), line(rice, { discountPaise: 4_000 }))], parts)).toEqual({
      text: 'Rice now has a discount of forty rupees.',
      states: [discountOf(rice)],
    });
    const both = [changed(line(rice), line(rice, { quantity: 2, discountPaise: 4_000 }))];
    expect(reading(both, parts)).toEqual({
      text: 'Rice again. Two bags now, price unavailable, with a discount of forty rupees.',
      states: [quantityOf(rice), discountOf(rice)],
    });
  });

  it('[F03] discounts incomplete: no price and no word of a discount', () => {
    const parts = { discountsComplete: false };
    const reduced = line(rice, { discountPaise: 4_000 });
    expect(said(null, reduced, parts)).toBe('Rice, five kilos, price unavailable.');
    expect(reading([changed(line(rice), reduced)], parts)).toEqual({
      text: 'Rice. One bag now, price unavailable.',
      states: [quantityOf(rice)],
    });
  });

  it('[F03] a quantity that is none is unavailable, never zero', () => {
    for (const quantity of [Number.NaN, -1, 1.5, 100]) {
      const now = { ...line(bread), quantity };
      expect(reading([changed(null, now)])).toEqual({
        text: 'Bread, quantity and price unavailable.',
        states: [],
      });
      expect(reading([changed(null, now), changed(null, line(tea))]).text).toBe(
        'Bread, quantity and price unavailable, and tea, one hundred sixty rupees.',
      );
    }
  });
});

describe('[F03] several items in one sentence', () => {
  it('[F03] two new ones: each with its own price, and no size', () => {
    expect(reading([changed(null, line(bread)), changed(null, line(tea))])).toEqual({
      text: 'Bread, one hundred rupees, and tea, one hundred sixty rupees.',
      states: [linePrice(bread), linePrice(tea)],
    });
  });

  it('[F03] three: the quantity above one, now for what was told before, and what a discount leaves', () => {
    expect(
      reading([
        changed(line(coffee), line(coffee, { quantity: 2 })),
        changed(null, line(rice, { discountPaise: 4_000 })),
        changed(null, line(bread, { quantity: 3 })),
      ]).text,
    ).toBe(
      'Instant coffee, two packets now, four hundred eighty rupees, and rice, three hundred sixty rupees, after a discount of forty rupees, and bread, three loaves, three hundred rupees.',
    );
  });

  it('[F03] four of mixed kinds: what was taken off comes last, apart from what is on the bill', () => {
    expect(
      reading([
        changed(line(bread), line(bread, { quantity: 0 })),
        changed(line(coffee, { quantity: 2 }), line(coffee)),
        changed(line(rice, { discountPaise: 4_000 }), line(rice)),
        changed(line(tea), line(tea, { quantity: 0 })),
      ]),
    ).toEqual({
      text: 'Instant coffee, one packet now, two hundred forty rupees, and rice, four hundred rupees now, without a discount, but bread and tea were taken off your bill.',
      states: [linePrice(coffee), linePrice(rice), quantityOf(bread), quantityOf(tea)],
    });
  });

  it('[F03] a discount put on an item told before, and only removals', () => {
    expect(
      reading([
        changed(line(rice), line(rice, { discountPaise: 4_000 })),
        changed(line(bread), line(bread, { quantity: 0 })),
      ]).text,
    ).toBe(
      'Rice, three hundred sixty rupees now, after a discount of forty rupees, but bread was taken off your bill.',
    );
    expect(
      reading([
        changed(line(bread), line(bread, { quantity: 0 })),
        changed(line(tea), line(tea, { quantity: 0 })),
      ]).text,
    ).toBe('Bread and tea were taken off your bill.');
  });

  it('[F03] with prices or discounts incomplete', () => {
    const both = [
      changed(null, line(bread)),
      changed(line(rice, { discountPaise: 4_000 }), line(rice)),
    ];
    expect(reading(both, { pricesComplete: false })).toEqual({
      text: 'Bread, price unavailable, and rice, price unavailable, without a discount.',
      states: [quantityOf(bread), quantityOf(rice), discountOf(rice)],
    });
    expect(reading(both, { discountsComplete: false })).toEqual({
      text: 'Bread, price unavailable, and rice, price unavailable.',
      states: [quantityOf(bread), quantityOf(rice)],
    });
  });

  it('[F03] no change has no words, and more than four leave nothing out', () => {
    expect(readingWords(sampleView(), [])).toEqual({ text: '', states: [] });
    const bill = nineLineView();
    const { text, states } = readingWords(
      bill,
      bill.lines.map((now) => changed(null, now)),
    );
    expect(states).toHaveLength(9);
    for (const { item: of } of bill.lines) expect(text.toLowerCase()).toContain(of.spokenName);
  });
});

describe('[F03][F06] a whole call in which the shopper only listens', () => {
  it('[F03][F06] every sentence of it, and how long each takes to say by the estimate', () => {
    const one = line(coffee);
    const two = line(coffee, { quantity: 2 });
    const bill = sampleView();
    const spoken = [
      NOTHING_SCANNED,
      said(null, one),
      said(null, line(rice)),
      said(one, two),
      said(null, line(bread)),
      said(null, line(tea)),
      readingTotal(bill, bill.lines).text,
      HOW_TO_CHANGE,
      readyWords({ ...bill, state: 'READY' }, 'readItems').text,
    ];
    expect(spoken.map((text) => [text, estimatedSpeakingMs(text)])).toEqual([
      ['Nothing is scanned yet. I will read each item as it is scanned.', 6_850],
      ['Instant coffee, two hundred grams, two hundred forty rupees.', 5_050],
      ['Rice, five kilos, four hundred rupees.', 3_700],
      ['Instant coffee again. Two packets now, four hundred eighty rupees.', 5_500],
      ['Bread, four hundred grams, one hundred rupees.', 4_150],
      ['Tea, two hundred fifty grams, one hundred sixty rupees.', 5_050],
      [
        'Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
        15_400,
      ],
      ['You can ask me anything about it, or say only totals, or stop reading.', 7_300],
      [
        'Your basket is marked ready for checkout. Four different items are on your bill, five units in all. Your current total is one thousand one hundred forty rupees. Shall I read every item?',
        15_850,
      ],
    ]);
  });
});

describe('[F03] the opening and the total', () => {
  it('[F03] the lines on the bill are read as the whole-bill reading does', () => {
    const bill = sampleView();
    expect(openingLine(bill, bill.lines.slice(0, 3))).toEqual({
      text: 'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.',
      states: [linePrice(coffee), linePrice(rice), linePrice(bread)],
    });
    const { text } = readingTotal(bill, []);
    expect(`${openingLine(bill, bill.lines).text} ${text}`).toBe(billWords(bill).text);
    expect(openingLine(bill, [])).toEqual({ text: '', states: [] });
  });

  const total = 'Your current total is one thousand one hundred forty rupees.';
  const offer = 'Rice has an offer of forty rupees off, which is not on your bill yet.';

  it('[F03] the total alone, and with the offer that waits', () => {
    const bill = sampleView();
    expect(readingTotal(bill, [])).toEqual({ text: total, states: [TOTAL] });
    expect(readingTotal(bill, sampleLines())).toEqual({
      text: `${total} ${offer} You can ask the cashier for it.`,
      states: [TOTAL, discountOf(rice)],
    });
    expect(readingTotal(bill, sampleLines(), false).text).toBe(`${total} ${offer}`);
  });

  it('[F03] two offers, and that the cashier can be asked once for both', () => {
    const bill = nineLineView();
    expect(readingTotal(bill, bill.lines).text).toMatch(
      /Rice has an offer .+ yet\. Honey has an offer of twenty rupees off, which is not on your bill yet\. You can ask the cashier for them\.$/,
    );
  });

  it('[F03] an offer that is on the line by now, off the bill, not known or not to be told is left out', () => {
    const offered = [line(rice)];
    expect(readingTotal(reducedView(), offered).text).toBe(
      'Your current total is one thousand one hundred rupees.',
    );
    expect(readingTotal(view({ lines: [line(bread)] }), offered).text).toBe(
      'Your current total is one hundred rupees.',
    );
    expect(readingTotal(sampleView({ store: null }), offered).text).toBe(total);
    expect(readingTotal(sampleView({ discountsComplete: false }), offered)).toEqual({
      text: 'The total is unavailable, because the discount information is incomplete.',
      states: [],
    });
    const above = [storeItem(rice, { offerPaise: 40_001 })];
    expect(readingTotal(sampleView({ store: above }), offered).text).toBe(total);
  });

  it('[F03] a total that cannot be given says why and states nothing; an empty bill says so', () => {
    expect(readingTotal(sampleView({ pricesComplete: false }), [])).toEqual({
      text: 'The total is unavailable, because the price information is incomplete.',
      states: [],
    });
    expect(readingTotal(view(), [])).toEqual({
      text: 'No items are on the bill. Your current total is zero rupees.',
      states: [TOTAL],
    });
  });
});

describe('[F06] the words at Ready', () => {
  const total = 'Your current total is one thousand one hundred forty rupees.';
  const ready = 'Your basket is marked ready for checkout.';

  it('[F06] how many items and units, the total, and the last sentence', () => {
    const bill = sampleView({ state: 'READY' });
    const words = `${ready} Four different items are on your bill, five units in all. ${total}`;
    expect(readyWords(bill, 'none').text).toBe(words);
    expect(readyWords(bill, 'key7').text).toBe(`${words} Press 7 to hear it again.`);
    expect(readyWords(bill, 'readItems').text).toBe(`${words} Shall I read every item?`);
    expect(readyWords(bill, 'none').states).toEqual([
      ...[coffee, rice, bread, tea].map((sku) => ({ ...quantityOf(sku), unnamed: true })),
      TOTAL,
    ]);
  });

  it('[F03][F06] while every item is read the count rests on the line prices too, in the same words', () => {
    const counts = [coffee, rice, bread, tea].map((sku) => ({ ...quantityOf(sku), unnamed: true }));
    const prices = [coffee, rice, bread, tea].map((sku) => ({ ...linePrice(sku), unnamed: true }));
    const bill = sampleView({ state: 'READY' });
    for (const end of ['readItems', 'key7', 'none'] as const) {
      const words = readyWords(bill, end, true);
      expect(words.text).toBe(readyWords(bill, end).text);
      expect(words.states).toEqual([...counts, ...prices, TOTAL]);
    }
    // The line of a bill with one item says its quantity, and not its price.
    const single = view({ state: 'READY', lines: [line(tea)] });
    expect(readyWords(single, 'none').states).toEqual([quantityOf(tea), TOTAL]);
    expect(readyWords(single, 'none', true).states).toEqual([
      quantityOf(tea),
      { ...linePrice(tea), unnamed: true },
      TOTAL,
    ]);
    // A price that cannot be given is nothing to rest on.
    for (const missing of [{ pricesComplete: false }, { discountsComplete: false }]) {
      expect(readyWords({ ...bill, ...missing }, 'none', true).states).toEqual(counts);
    }
  });

  it('[F06] what was taken off by name, and after six how many more', () => {
    const lines = [line(coffee), line(rice)];
    const taken = readyWords(
      view({ state: 'READY', lines, removed: [line(bread, { quantity: 0 })] }),
      'none',
    );
    expect(taken.text).toBe(
      `${ready} Two different items are on your bill, one of each. One item was taken off your bill, bread. Your current total is six hundred forty rupees.`,
    );
    expect(taken.states).toContainEqual(quantityOf(bread));
    const nine = nineLineView();
    const removed = nine.lines.slice(1).map((each) => ({ ...each, quantity: 0 }));
    expect(
      readyWords({ ...nine, state: 'READY', lines: [line(coffee)], removed }, 'none').text,
    ).toContain(
      'Eight items were taken off your bill, rice, bread, tea, sugar, salt, honey and two more.',
    );
  });

  it('[F06] an item that was taken off and is on the bill again was not taken off', () => {
    const { text } = readyWords(
      { ...OPEN_BILLS['bread removed and scanned again'], state: 'READY' },
      'none',
    );
    expect(text).not.toContain('taken off');
  });

  it('[F06] an empty bill says so once and offers nothing to read', () => {
    const empty = view({ state: 'READY' });
    expect(readyWords(empty, 'readItems').text).toBe(
      `${ready} No items are on the bill. Your current total is zero rupees.`,
    );
    expect(readyWords({ ...empty, pricesComplete: false }, 'none').text).toBe(
      `${ready} No items are on the bill. The total is unavailable, because the price information is incomplete.`,
    );
  });

  it('[F06] in every other state the words are those of the review total', () => {
    const others: readonly BasketView[] = [
      sampleView(),
      sampleView({ state: 'CLOSED' }),
      ...Object.values(UNAVAILABLE),
    ];
    for (const bill of others) {
      expect(readyWords(bill, 'none').text).toBe(reviewTotalWords(bill, false));
      expect(readyWords(bill, 'key7').text).toBe(reviewTotalWords(bill, true));
      expect(readyWords(bill, 'none').states).toEqual(bill.available ? [TOTAL] : []);
    }
    expect(readyWords(sampleView(), 'readItems').text).toBe(
      `Your basket is no longer marked ready. ${total} Shall I read every item?`,
    );
    for (const bill of others.slice(1)) {
      expect(readyWords(bill, 'readItems').text).toBe(reviewTotalWords(bill, false));
    }
    const review = reviewTotalWords(sampleView({ state: 'READY' }), true);
    expect(review.startsWith(ready) && review.endsWith('Press 7 to hear it again.')).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * What holds for the words of any bill
 * ------------------------------------------------------------------------------------------ */

const FORBIDDEN =
  /\b(?:duplicate|mistake|error|extra|wrong|sav(?:e|ed|es|ing|ings)|difference|paid|pay|payment|quiet|silent|undefined|null|NaN)\b/i;

/** The words hold whole sentences, and nothing that the reading never says. */
function expectSentences(text: string): void {
  expect(text).toMatch(/^[A-Z].*[.?]$/);
  expect(text).not.toMatch(FORBIDDEN);
  expect(text).not.toMatch(/[!:;]| {2}|\.\.| [,.]|,,/);
  if (text.includes('?')) expect(text.endsWith(READ_EVERY_ITEM)).toBe(true);
  expect(text.replace(READ_EVERY_ITEM, '')).not.toContain('?');
}

describe('[F03] what holds for the words of any bill', () => {
  it('[F03] the fixed words', () => {
    expect(NOTHING_SCANNED).toBe('Nothing is scanned yet. I will read each item as it is scanned.');
    expect(HOW_TO_CHANGE).toBe(
      'You can ask me anything about it, or say only totals, or stop reading.',
    );
    expect(READ_EVERY_ITEM).toBe('Shall I read every item?');
    for (const words of [READING_TOTALS, READING_NOTHING]) {
      expect(words).toContain('say read every item.');
    }
    const fixed = [
      NOTHING_SCANNED,
      HOW_TO_CHANGE,
      READ_EVERY_ITEM,
      BILL_LOST_WHILE_ASKED,
      READING_ITEMS,
      READING_TOTALS,
      READING_NOTHING,
      NOTHING_NEW,
      HEARD_ANYWAY,
    ];
    for (const words of fixed) {
      expectSentences(words);
      expect(words).not.toMatch(/\d|rupee|coffee|rice|bread|tea\b/i);
    }
  });

  /** The same numbers on every run. */
  function numbers(seed: number): (below: number) => number {
    let state = seed;
    return (below) => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return (state >>> 8) % below;
    };
  }

  const QUANTITIES = [1, 1, 1, 2, 3, 11, 99, Number.NaN];
  const TOLD_QUANTITIES = [null, 0, 1, 2, 3, 98, Number.NaN];
  const DISCOUNTS = [0, 0, 1_000, 4_050, Number.NaN];

  /** A made-up bill, and what was told of each of its items. */
  function madeUp(next: (below: number) => number): {
    readonly bill: BasketFacts;
    readonly changes: readonly ReadingChange[];
  } {
    const pick = <T>(from: readonly T[]): T => from[next(from.length)] as T;
    const skus = Object.values(SKU).filter(() => next(3) > 0);
    const each = (skus.length === 0 ? [rice] : skus).map((sku) => {
      const gone = next(5) === 0;
      const now = line(sku, {
        quantity: gone ? 0 : pick(QUANTITIES),
        discountPaise: pick(DISCOUNTS),
      });
      const told: ToldItem | null =
        next(3) === 0
          ? null
          : {
              quantity: pick(TOLD_QUANTITIES),
              linePricePaise: pick([null, 5_000, now.linePricePaise]),
              discountPaise: pick([null, ...DISCOUNTS]),
            };
      return { now, change: { item: now.item, told, line: gone ? null : now } };
    });
    const bill = view({
      lines: each.map(({ now }) => now).filter(({ quantity }) => quantity !== 0),
      removed: each.map(({ now }) => now).filter(({ quantity }) => quantity === 0),
      pricesComplete: next(5) > 0,
      discountsComplete: next(5) > 0,
      state: pick(['SCANNING', 'READY', 'CLOSED'] as const),
      ...(next(4) === 0 ? { store: null } : {}),
    });
    return { bill, changes: each.map(({ change }) => change).slice(0, 4) };
  }

  const amount = (paise: number): string | null => {
    const checked = toPaise(paise);
    return checked.ok ? amountInWords(checked.value) : null;
  };
  const amountsIn = (text: string): readonly string[] =>
    [...text.matchAll(AMOUNT_SAID)].map(([words]) => words.trim());
  /** The price and the discount of a line that may be said; not one while the data is incomplete. */
  const sayable = ({ pricesComplete, discountsComplete }: BasketFacts, now: LineFacts) => {
    const discount =
      discountsComplete && now.discountPaise !== 0 ? amount(now.discountPaise) : null;
    const price = pricesComplete && discountsComplete ? amount(now.linePricePaise) : null;
    return { price, discount };
  };
  const countable = ({ quantity }: LineFacts): boolean => countInWords(quantity) !== null;

  /** Every count of units in the words, by the number said before a unit of an item. */
  const countsIn = (text: string): readonly string[] =>
    [
      ...text
        .toLowerCase()
        .matchAll(/(?:^|[,.] )([a-z ]+?) (?:packets?|bags?|loaf|loaves|box|boxes)\b/g),
    ].map(([, count]) => count ?? '');

  it('[F03] every amount and count is the line it is said of, every fact said is stated and no other, and nothing throws', () => {
    const next = numbers(20_270_101);
    const seen = { prices: 0, discounts: 0, counts: 0, several: 0 };
    for (let round = 0; round < 4_000; round += 1) {
      const { bill, changes } = madeUp(next);
      const words = readingWords(bill, changes);
      const { text, states } = words;
      const about = `${JSON.stringify(changes)}: ${text}`;
      expectSentences(text);
      const on = changes.filter(({ line: now }) => now !== null);
      // In a sentence for several, the words about each item stand alone, in their order.
      const several = changes.length > 1;
      const phrases = several ? text.slice(0, -1).split(/, and |, but /) : [text];
      if (several) seen.several += 1;
      const expected = on.flatMap(({ line: now }, at) => {
        if (now === null) return [];
        const phrase = phrases[at] ?? '';
        expect(phrase.toLowerCase().startsWith(now.item.spokenName), about).toBe(true);
        const { price, discount } = sayable(bill, now);
        const allowed = [price, discount].filter((words) => words !== null);
        const amounts = amountsIn(phrase);
        expect(
          amounts.every((words) => allowed.includes(words)),
          about,
        ).toBe(true);
        for (const count of countsIn(phrase)) {
          if (count === 'a') continue;
          seen.counts += 1;
          expect(count, about).toBe(countInWords(now.quantity));
        }
        if (!countable(now)) {
          expect(phrase, about).toContain('quantity and price unavailable');
          return [];
        }
        const { lineId } = now;
        if (price !== null) {
          seen.prices += 1;
          expect(amounts, about).toContain(price);
          if (discount !== null) {
            seen.discounts += 1;
            expect(amounts, about).toContain(discount);
          }
          return [{ field: 'linePrice', lineId }];
        }
        const alone = /^[a-z ]+ (?:now|no longer) has [^.]+\.$/i.test(phrase);
        const tellsDiscount = discount !== null || /without a discount|no longer has/.test(phrase);
        return [
          ...(alone ? [] : [{ field: 'quantity', lineId }]),
          ...(tellsDiscount ? [{ field: 'discount', lineId }] : []),
        ];
      });
      const gone = changes.flatMap(({ item: { sku }, line: now }) =>
        now === null ? [{ field: 'quantity', lineId: lineIdOf(sku) }] : [],
      );
      const facts = states.filter(({ field }) => field !== 'size');
      const sorted = (list: readonly object[]): readonly string[] =>
        list.map((one) => JSON.stringify(one)).sort();
      expect(sorted(facts), about).toEqual(sorted([...expected, ...gone]));
      expect(statedFrom(bill, ...states), about).toEqual(states);
      expect(states.length > facts.length, about).toBe(
        / (?:grams|kilos)[,.]/.test(text) && !several,
      );
      for (const { item: of } of changes) {
        expect(text.toLowerCase(), about).toContain(of.spokenName);
      }
      expect(readingWords(bill, changes)).toEqual(words);
    }
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(500);
  });

  it('[F03][F06] the opening, the total and the words at Ready on any bill', () => {
    const next = numbers(7);
    const bills: BasketView[] = [
      ...Object.values(OPEN_BILLS),
      ...Object.values(OPEN_BILLS).flatMap((bill) =>
        bill.available ? [{ ...bill, state: 'READY' as const }] : [],
      ),
      ...Array.from({ length: 1_000 }, () => madeUp(next).bill),
    ];
    for (const bill of bills) {
      const lines = bill.available ? bill.lines : [];
      const totals = bill.available && bill.pricesComplete && bill.discountsComplete;
      const each = lines.flatMap((now) =>
        Object.values(sayable(bill as BasketFacts, now)).filter((words) => words !== null),
      );
      const total = bill.available && totals ? amount(bill.totalPaise) : null;
      const spoken: ReadingWords[] = [];
      if (bill.available) {
        if (lines.length > 0) {
          const opening = openingLine(bill, lines.slice(0, 3));
          spoken.push(opening);
          expect(amountsIn(opening.text).every((words) => each.includes(words))).toBe(true);
        }
        for (const mayAsk of [true, false]) {
          const reading = readingTotal(bill, bill.lines, mayAsk);
          spoken.push(reading);
          const offers = (bill.store ?? []).map(({ offerPaise }) => amount(offerPaise ?? 0));
          const allowed = [total, ...(bill.discountsComplete ? offers : [])];
          expect(amountsIn(reading.text).every((words) => allowed.includes(words))).toBe(true);
          expect(reading.states.some(({ field }) => field === 'total')).toBe(total !== null);
          if (!mayAsk) expect(reading.text).not.toContain('You can ask');
        }
      }
      for (const end of ['readItems', 'key7', 'none'] as const) {
        const words = readyWords(bill, end);
        const everyItem = readyWords(bill, end, true);
        expect(everyItem.text).toBe(words.text);
        spoken.push(words, everyItem);
        // For one item alone the count is told with its name.
        expect(amountsIn(words.text)).toEqual(total === null ? [] : [total]);
        if (bill.available && bill.state === 'READY' && lines.length > 1) {
          expect(words.text).toContain(
            `${(sumInWords(lines.length) ?? '').replace(/^./, (first) => first.toUpperCase())} different items are on your bill`,
          );
        }
        if (end !== 'readItems') expect(words.text).not.toContain('?');
      }
      for (const { text, states } of spoken) {
        expectSentences(text);
        // A line without a quantity states nothing, and all that is stated can be stated.
        expect(statedFrom(bill, ...states), text).toEqual(states);
      }
    }
  });

  it('[F03][F06] nothing throws, whatever it is given', () => {
    const nothings: readonly unknown[] = [null, undefined, {}, { available: true }, 7];
    const lists: readonly unknown[] = [null, [null], [{}], [{ item: null, told: 3, line: {} }]];
    for (const bill of [...nothings, sampleView()] as BasketFacts[]) {
      for (const list of lists) {
        expect(typeof readingWords(bill, list as ReadingChange[]).text).toBe('string');
        expect(typeof openingLine(bill, list as LineFacts[]).text).toBe('string');
        expect(typeof readingTotal(bill, list as LineFacts[]).text).toBe('string');
      }
      expect(typeof readyWords(bill, 'readItems').text).toBe('string');
    }
  });
});
