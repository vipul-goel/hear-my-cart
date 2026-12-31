import { LineIdSchema, OPEN_ASKS, SkuSchema, type OpenAsk } from '@hear-my-cart/contracts';
import { toPaise } from '@hear-my-cart/domain/money';
import { describe, expect, it } from 'vitest';

import type { BasketFacts, BasketView, LineFacts } from '../../../../src/services/facade.js';
import { billWords, openAnswer } from '../../../../src/voice/templates/query/index.js';
import { NO_ITEM_DISCOUNT, expectNoAmount, names } from '../queries/spoken.js';
import {
  BILLS,
  NOT_CHANGED,
  NOT_ON_BILL_YET,
  TAKEN_OFF,
  WOULD_BE,
  amountsIn,
  expectAmounts,
  harnessWith,
  having,
  linePrice,
  offer,
  onBill,
  openQuestion,
  skuOf,
  total,
  unit,
  wanted,
  type Asked,
  type BillName,
} from './open-support.js';

/*
 * What an answer may say when something is not known, and how it tells an offer from a discount and
 * what would be from what is. A value that is not known is never said as zero or as none.
 */

const factsOf = (name: BillName): BasketFacts => harnessWith(name).basket();

function answer(view: BasketView, asked: Asked, from?: number, facts?: BasketFacts) {
  const [question] = wanted([asked]);
  if (question === undefined) throw new Error('No question was given.');
  const items = facts ?? view;
  return openAnswer(view, openQuestion(items, question), null, from);
}

/** Each kind of question once, about something that it can be about on the sample bill. */
const ABOUT: Readonly<Partial<Record<OpenAsk, Asked>>> = {
  quantity: { ask: 'quantity', items: ['coffee'] },
  size: { ask: 'size', items: ['rice'] },
  unitPrice: { ask: 'unitPrice', items: ['coffee'] },
  linePrice: { ask: 'linePrice', items: ['coffee'] },
  discount: { ask: 'discount', items: ['rice'] },
  offer: { ask: 'offer', items: ['rice'] },
  onBill: { ask: 'onBill', items: ['tea'] },
  sum: { ask: 'sum', items: ['tea', 'bread'] },
  totalIfQuantity: { ask: 'totalIfQuantity', items: ['coffee'], number: 1 },
  totalIfChange: { ask: 'totalIfChange', items: ['tea'], number: 1 },
  totalIfRemoved: { ask: 'totalIfRemoved', items: ['tea'] },
  totalIfOffer: { ask: 'totalIfOffer', items: ['rice'] },
};
const EVERY_ASK: readonly Asked[] = OPEN_ASKS.map((ask) => ABOUT[ask] ?? { ask });
/** The questions that a count, a price or a discount answers. */
const FACTUAL = EVERY_ASK.filter(({ ask }) => ask !== 'status' && ask !== 'noData');

const UNKNOWN_DISCOUNT_ASKS: readonly Asked[] = [
  { ask: 'discount' },
  { ask: 'discount', items: ['rice'] },
  { ask: 'discount', of: 'discounted' },
  { ask: 'offer', of: 'offered' },
  { ask: 'offer', items: ['rice'] },
  { ask: 'discountsTotal' },
];
/** Words that say there is none. */
const NONE =
  /\b(?:no (?:item )?(?:discounts?|offers?)|nothing (?:is|was|has been) taken off|none)\b/i;

describe('[T03] what is not known is never said as zero or as none', () => {
  it.each(['gap', 'stale'] as const)(
    '[T03] with the bill unavailable (%s) no question gets an amount, a count or a "none"',
    (reason) => {
      const facts = factsOf('sample');
      const view: BasketView = { available: false, reason };
      for (const asked of FACTUAL) {
        const { text, next } = answer(view, asked, undefined, facts);
        expectNoAmount(text, asked.ask);
        expect(text, asked.ask).not.toMatch(NONE);
        expect(text, asked.ask).not.toMatch(
          /\b(?:two|four|five) (?:packets|items|units|different)\b/i,
        );
        expect(next).toBeNull();
      }
    },
  );

  it('[T03] with incomplete prices no question gets an amount of the bill', () => {
    const view: BasketFacts = { ...factsOf('sample'), pricesComplete: false };
    for (const asked of FACTUAL) {
      const amounts = amountsIn(answer(view, asked).text);
      // The offer of the store is not a price: it alone may still be told.
      expect(
        amounts.filter((amount) => amount !== offer('rice')),
        asked.ask,
      ).toEqual([]);
    }
  });

  it('[T03] with incomplete discounts nothing is said of there being none, and no offer or total either', () => {
    const view: BasketFacts = { ...factsOf('sample'), discountsComplete: false };
    for (const asked of UNKNOWN_DISCOUNT_ASKS) {
      const { text } = answer(view, asked);
      expectNoAmount(text, JSON.stringify(asked));
      expect(text).not.toMatch(NO_ITEM_DISCOUNT);
      expect(text).not.toMatch(NONE);
    }
    // The total and a sum of line prices take the discounts off, so they are not known either.
    for (const ask of ['total', 'sum'] as const) expectNoAmount(answer(view, { ask }).text, ask);
  });

  it('[T03] with the store’s list unread nothing is said of there being no discount or no offer', () => {
    for (const name of ['sample', 'noOffer'] as const) {
      const view: BasketFacts = { ...factsOf(name), store: null };
      for (const asked of [
        { ask: 'discount' },
        { ask: 'offer', of: 'offered' },
        { ask: 'offer', items: ['tea'] },
        { ask: 'unitPrice', of: 'store' },
        { ask: 'unitPrice', items: ['filter'] },
        { ask: 'totalIfOffer', of: 'offered' },
      ] satisfies Asked[]) {
        const { text } = answer(view, asked);
        expect(text, JSON.stringify(asked)).not.toMatch(NO_ITEM_DISCOUNT);
        expect(text, JSON.stringify(asked)).not.toMatch(NONE);
        expectNoAmount(text, JSON.stringify(asked));
      }
    }
  });
});

describe('[T03] a discount and an offer', () => {
  it('[T10] "no discount" is said only when there is neither a discount nor an offer that is not applied', () => {
    expect(answer(factsOf('noOffer'), { ask: 'discount' }).text).toMatch(NO_ITEM_DISCOUNT);
    for (const name of ['sample', 'riceOff'] as const) {
      expect(answer(factsOf(name), { ask: 'discount' }).text).not.toMatch(NO_ITEM_DISCOUNT);
    }
  });

  it('[T10] an offer that is not applied is told as one in every answer that names it', () => {
    const view = factsOf('sample');
    for (const asked of [...UNKNOWN_DISCOUNT_ASKS, { ask: 'line' } as const]) {
      const { text } = answer(view, asked);
      if (!amountsIn(text).includes(offer('rice'))) continue;
      expect(text).toMatch(NOT_ON_BILL_YET);
      expect(text).not.toMatch(TAKEN_OFF);
    }
  });

  it('[T10] once it is applied it is told as a discount, and no more as an offer', () => {
    const view = factsOf('riceOff');
    for (const asked of UNKNOWN_DISCOUNT_ASKS) {
      expect(answer(view, asked).text, JSON.stringify(asked)).not.toMatch(NOT_ON_BILL_YET);
    }
    expectAmounts(
      answer(view, { ask: 'discount' }).text,
      [offer('rice')],
      [unit('rice'), linePrice(BILLS.riceOff, 'rice')],
    );
    // Applied once already, the offer takes nothing more off.
    const again = answer(view, { ask: 'totalIfOffer', items: ['rice'] }).text;
    expect(amountsIn(again)).not.toContain(total(BILLS.riceOff) - offer('rice'));
  });

  it('[T03] the total before discounts, the discounts and the total are three facts', () => {
    const view = factsOf('riceOff');
    const before = answer(view, { ask: 'totalBeforeDiscounts' }).text;
    expectAmounts(before, [total(BILLS.sample)], [offer('rice'), total(BILLS.riceOff)]);
    expectAmounts(answer(view, { ask: 'discountsTotal' }).text, [offer('rice')]);
    expectAmounts(answer(view, { ask: 'total' }).text, [total(BILLS.riceOff)]);
  });
});

describe('[T03] what the total would be', () => {
  const { sample, riceOff } = BILLS;
  it.each([
    [
      'fewer coffees',
      'sample',
      { ask: 'totalIfQuantity', items: ['coffee'], number: 1 },
      having(sample, 'coffee', { quantity: 1 }),
    ],
    [
      'many loaves',
      'sample',
      { ask: 'totalIfQuantity', items: ['bread'], number: 40 },
      having(sample, 'bread', { quantity: 40 }),
    ],
    [
      'two more teas',
      'sample',
      { ask: 'totalIfChange', items: ['tea'], number: 2 },
      having(sample, 'tea', { quantity: 3 }),
    ],
    [
      'no rice',
      'sample',
      { ask: 'totalIfRemoved', items: ['rice'] },
      having(sample, 'rice', { quantity: 0 }),
    ],
    [
      'no rice, with its discount gone too',
      'riceOff',
      { ask: 'totalIfRemoved', items: ['rice'] },
      having(riceOff, 'rice', { quantity: 0 }),
    ],
    [
      'two bags, with the discount once',
      'riceOff',
      { ask: 'totalIfQuantity', items: ['rice'], number: 2 },
      having(riceOff, 'rice', { quantity: 2 }),
    ],
    ['the offer', 'sample', { ask: 'totalIfOffer', items: ['rice'] }, riceOff],
  ] satisfies [string, BillName, Asked, typeof sample][])(
    '[T03] with %s: the sum is right, it is said as "would be", and the bill has not changed',
    (_what, name, asked, then) => {
      const { text } = answer(factsOf(name), asked);
      expectAmounts(text, [total(then)], [total(BILLS[name]), offer('rice')]);
      expect(text).toMatch(WOULD_BE);
      expect(text).toMatch(NOT_CHANGED);
    },
  );

  it('[T03] a quantity that no line can hold gets no total', () => {
    const { text } = answer(factsOf('sample'), {
      ask: 'totalIfChange',
      items: ['coffee'],
      number: -5,
    });
    expect(amountsIn(text).filter((amount) => amount !== total(BILLS.sample))).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Long lists
 * ------------------------------------------------------------------------------------------ */

const GOODS = 'soap salt sugar milk butter honey jam oats lentils flour cumin pepper raisins'.split(
  ' ',
);

/** A bill of this many made-up items, the first at ten rupees and each next one ten rupees dearer. */
function longBill(count: number): { view: BasketFacts; goods: string[]; sum: number } {
  const facts = factsOf('sample');
  const [pattern] = facts.lines;
  if (pattern === undefined) throw new Error('The sample has no line.');
  const goods = GOODS.slice(0, count);
  const paise = (amount: number) => {
    const made = toPaise(amount);
    if (!made.ok) throw new Error('Not an amount.');
    return made.value;
  };
  const lines = goods.map((name, at): LineFacts => ({
    ...pattern,
    lineId: LineIdSchema.parse(`line-${name}`),
    item: { ...pattern.item, sku: SkuSchema.parse(`SKU-${String(at)}`), name, spokenName: name },
    quantity: 1,
    unitPricePaise: paise((at + 1) * 1000),
    linePricePaise: paise((at + 1) * 1000),
    discountPaise: paise(0),
    hasOffer: false,
  }));
  const sum = (count * (count + 1) * 1000) / 2;
  const view: BasketFacts = {
    ...facts,
    lines,
    totalPaise: paise(sum),
    catalog: lines.map(({ item }) => item),
    store: lines.map(({ item, unitPricePaise }) => ({ item, unitPricePaise, offerPaise: null })),
  };
  return { view, goods, sum };
}

describe('[F02] a list of more than six entries', () => {
  const LINES: Asked = { ask: 'line' };

  it.each([7, 8, 12, 13])(
    '[F02] %d items are read six at a time, each once and in order',
    (count) => {
      const { view, goods, sum } = longBill(count);
      for (const read of [
        (from?: number) => answer(view, LINES, from),
        (from?: number) => billWords(view, from),
      ]) {
        const heard: string[] = [];
        let from: number | null = 0;
        for (let part = 0; from !== null; part += 1) {
          expect(part, 'the list comes to an end').toBeLessThan(4);
          const { text, next }: { text: string; next: number | null } = read(from);
          const here = goods.filter((name) => names(text, name));
          expect(here, text).toEqual(goods.slice(part * 6, part * 6 + 6));
          // The total stands at the end of the bill, and not before.
          const prices = here.map((name) => (goods.indexOf(name) + 1) * 1000);
          expectAmounts(
            text,
            next === null ? [...prices, sum] : prices,
            next === null ? [] : [sum],
          );
          heard.push(...here);
          from = next;
        }
        expect(heard).toEqual(goods);
      }
    },
  );

  it('[F02] six items are read at once, with the total', () => {
    const { view, goods, sum } = longBill(6);
    const { text, next } = answer(view, LINES);
    expect(goods.every((name) => names(text, name))).toBe(true);
    expect(amountsIn(text)).toContain(sum);
    expect(next).toBeNull();
  });

  it('[F02] an empty bill is said to have no items, and no price is made up', () => {
    const view: BasketFacts = { ...longBill(0).view, removed: [] };
    const { text, next } = answer(view, LINES);
    expect(text).toMatch(/\b(?:no items|nothing|empty)\b/i);
    expect(amountsIn(text).filter((amount) => amount !== 0)).toEqual([]);
    expect(next).toBeNull();
  });

  it('[F02] the whole bill names each line of the sample with its line price, then the total last', () => {
    const { sample } = BILLS;
    const { text } = billWords(factsOf('sample'));
    const amounts = amountsIn(text);
    expect(amounts.at(-1)).toBe(total(sample));
    for (const name of onBill(sample)) expect(amounts).toContain(linePrice(sample, name));
    expect(factsOf('sample').lines.map(({ item }) => item.sku)).toEqual(onBill(sample).map(skuOf));
  });
});
