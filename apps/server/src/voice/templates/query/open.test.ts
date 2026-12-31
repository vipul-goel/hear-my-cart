import { QUESTION_SCOPES } from '@hear-my-cart/contracts';
import { toPaise } from '@hear-my-cart/domain/money';
import { describe, expect, it } from 'vitest';

import type {
  BasketFacts,
  BasketView,
  ItemKey,
  LineFacts,
  OpenQuestion,
} from '../../../services/facade.js';
import { amountInWords } from '../amount.js';
import { billWords, lineWords, openAnswer, queryAnswer, requestStatusAnswer } from './index.js';
import {
  AMOUNT_SAID,
  NOBODY_KNOWS,
  OPEN_BILLS,
  SKU,
  UNAVAILABLE,
  breadReducedView,
  everyOpenQuestion,
  keyOf,
  line,
  lineIdOf,
  nineLineView,
  reducedView,
  request,
  sampleLines,
  sampleView,
  storeItem,
  view,
  viewMissing,
} from './test-support.js';

/*
 * The answers to open questions: every ask over every scope on bills of every kind, the exact words
 * of the main ones, and the words that read a line and the bill aloud. That the words state what the
 * record of spoken facts is told is held in `voice/session/facts/facts.test.ts`.
 */

const asking = (
  ask: OpenQuestion['ask'],
  of: OpenQuestion['of'] = 'all',
  skus: readonly string[] = [],
  number = 0,
): OpenQuestion => ({ ask, of, items: skus.map(keyOf), number });

const said = (bill: BasketView, ...question: Parameters<typeof asking>): string =>
  openAnswer(bill, asking(...question), null).text;

const BILLS: readonly (readonly [string, BasketView])[] = Object.entries(OPEN_BILLS);

/* ------------------------------------------------------------------------------------------ *
 * The amounts an answer may say
 * ------------------------------------------------------------------------------------------ */

const inWords = (paise: number): string | null => {
  const checked = toPaise(paise);
  return checked.ok ? amountInWords(checked.value) : null;
};

/** Every sum of some of these amounts, with nothing for none of them. */
const someOf = (amounts: readonly number[]): readonly number[] =>
  amounts.reduce<readonly number[]>(
    (sums, amount) => [...new Set([...sums, ...sums.map((sum) => sum + amount)])],
    [0],
  );

/**
 * The amounts of the bill and of the store's list that may be said, by what the store declares
 * complete, and the sums of some lines, some discounts and some of the store's prices. What the
 * total would be is worked out in `wouldBe`.
 */
function amountsOf(bill: BasketFacts): ReadonlySet<string | null> {
  const { lines, totalPaise, pricesComplete, discountsComplete } = bill;
  const store = bill.store ?? [];
  const valid = (amounts: readonly (number | null)[]): number[] =>
    amounts.filter((amount): amount is number => toPaise(amount).ok);
  const taken = someOf(valid(lines.map(({ discountPaise }) => discountPaise)));
  const prices = [
    ...lines.map(({ unitPricePaise }) => unitPricePaise),
    ...someOf(valid(store.map(({ unitPricePaise }) => unitPricePaise))),
  ];
  const discounts = [...taken, ...store.map(({ offerPaise }) => offerPaise ?? 0)];
  const both = [
    totalPaise,
    ...someOf(valid(lines.map(({ linePricePaise }) => linePricePaise))),
    ...taken.map((discount) => totalPaise + discount),
  ];
  return new Set(
    [
      ...(pricesComplete ? prices : []),
      ...(discountsComplete ? discounts : []),
      ...(pricesComplete && discountsComplete ? both : []),
    ].map(inWords),
  );
}

/** The total after the change of a question, worked out a second time and in another way. */
function wouldBe(bill: BasketFacts, { ask, of, items, number }: OpenQuestion): string | null {
  const has = ({ sku, variant }: ItemKey, others: readonly ItemKey[]): boolean =>
    others.some((other) => other.sku === sku && other.variant === variant);
  const onBill = bill.lines.map(({ item: each }) => each);
  const offerFor = (each: ItemKey): number =>
    bill.store?.find(({ item: other }) => has(other, [each]))?.offerPaise ?? 0;
  const meant = (each: LineFacts): boolean =>
    of === 'all' ||
    (of === 'named' && has(each.item, items)) ||
    (of === 'several' && each.quantity > 1) ||
    (of === 'discounted' && each.discountPaise > 0) ||
    (of === 'offered' && each.discountPaise === 0 && offerFor(each.item) > 0) ||
    (of === 'removed' &&
      has(
        each.item,
        bill.removed.map((line) => line.item),
      ));
  const target = (now: number): number =>
    ask === 'totalIfRemoved' ? 0 : ask === 'totalIfChange' ? now + number : number;
  const lines = bill.lines.map((each) => {
    if (!meant(each)) return each.linePricePaise;
    if (ask === 'totalIfOffer') {
      return each.discountPaise === 0
        ? each.linePricePaise - offerFor(each.item)
        : each.linePricePaise;
    }
    const quantity = target(each.quantity);
    return quantity === 0 ? 0 : quantity * each.unitPricePaise - each.discountPaise;
  });
  const added = (bill.store ?? [])
    .filter(
      ({ item: each }) =>
        !has(each, onBill) &&
        (of === 'store' ||
          (of === 'named' && has(each, items)) ||
          (of === 'removed' &&
            has(
              each,
              bill.removed.map((line) => line.item),
            ))),
    )
    .map(({ unitPricePaise }) =>
      ask === 'totalIfOffer' || target(0) <= 0 ? 0 : target(0) * unitPricePaise,
    );
  return inWords([...lines, ...added].reduce((sum, amount) => sum + amount, 0));
}

describe('[F02] every ask over every scope', () => {
  for (const [name, bill] of BILLS) {
    it(`[F02] ${name}: every answer is one or more whole sentences in words, and says no amount the bill and the store's list do not give`, () => {
      const amounts = bill.available ? amountsOf(bill) : new Set<string | null>();
      const sizes = /\b\d+ (?:g|kg) (?:packet|bag|loaf|box|jar|bar)\b/g;
      const seen = { totals: 0, amounts: 0 };
      for (const question of everyOpenQuestion()) {
        let from: number | null = 0;
        while (from !== null) {
          const about = `${JSON.stringify(question)} from ${String(from)}`;
          const answer = openAnswer(bill, question, request('DELIVERED'), from);
          const { text } = answer;
          expect(text, about).toMatch(/^[A-Z].*\.$/);
          expect(text, about).not.toMatch(/undefined|null|NaN|\bobject\b|[?!:;]| {2}|\.\.| [,.]/);
          expect(text.replace(sizes, ''), about).not.toMatch(/\d/);
          expect(text, about).not.toMatch(/\bsav(?:e|ed|es|ing|ings)\b|\bpaid\b|payment|go on/i);
          for (const sentence of text.split(/(?<=\.) /)) {
            const would = sentence.includes(' would be ');
            const known = would ? new Set([wouldBe(bill as BasketFacts, question)]) : amounts;
            if (would) seen.totals += 1;
            for (const [amount] of sentence.matchAll(AMOUNT_SAID)) {
              seen.amounts += 1;
              expect(known.has(amount), `${about}: ${sentence}`).toBe(true);
            }
          }
          expect(answer.next === null || answer.next === from + 6, about).toBe(true);
          from = answer.next;
        }
      }
      if (['the sample bill', 'nine lines'].includes(name)) {
        expect(seen.totals).toBeGreaterThan(20);
        expect(seen.amounts).toBeGreaterThan(100);
      }
      if (!bill.available) expect(seen).toEqual({ totals: 0, amounts: 0 });
    });
  }

  it("[F02] 'no discount' is said only of a bill with no discount, no offer waiting and complete data; with the store's list unreadable never, and never 'no offer'", () => {
    const none = /No item discount is listed|no discount|has no offer/;
    let claimed = 0;
    for (const [name, bill] of BILLS) {
      if (!bill.available) continue;
      for (const question of everyOpenQuestion()) {
        const { text } = openAnswer(bill, question, null);
        const about = `${name}, ${JSON.stringify(question)}: ${text}`;
        if (bill.store === null || !bill.discountsComplete) expect(text, about).not.toMatch(none);
        if (text.includes('No item discount is listed on your bill.')) {
          claimed += 1;
          const offered = (bill.store ?? []).filter(({ offerPaise }) => offerPaise !== null);
          const waiting = bill.lines.some((each) =>
            offered.some(({ item: { sku } }) => sku === each.item.sku),
          );
          expect(waiting || bill.lines.some(({ discountPaise }) => discountPaise > 0)).toBe(false);
        }
      }
      const key5 = queryAnswer(bill, { field: 'discount' });
      if (bill.store === null) expect(key5, name).not.toMatch(none);
    }
    expect(claimed).toBeGreaterThan(0);
  });

  it('[F02] a view that cannot give facts: every ask but the status says so, with the reason, and gives none', () => {
    const reasons = {
      notLinked: 'this call is not connected to a bill',
      stale: 'the register has stopped sending updates',
      gap: 'some updates from the register were missed',
    } as const;
    for (const [reason, because] of Object.entries(reasons)) {
      const bill = UNAVAILABLE[reason as keyof typeof reasons];
      for (const question of everyOpenQuestion()) {
        const { text, next } = openAnswer(bill, question, null);
        expect(next).toBeNull();
        if (question.ask === 'status') continue;
        expect(text).toContain(`unavailable right now, because ${because}.`);
      }
    }
    expect(said(UNAVAILABLE.stale, 'dearest')).toBe(
      'Bill details are unavailable right now, because the register has stopped sending updates.',
    );
    expect(said(UNAVAILABLE.stale, 'noData')).toBe(
      "I don't have that information. Bill details are unavailable right now, because the register has stopped sending updates.",
    );
  });

  it('[F02] it never throws and is never empty, whatever it is given', () => {
    const broken: unknown[] = [
      [sampleView(), { ask: 'noSuchAsk', of: 'noSuchScope', items: [], number: 0 }],
      [sampleView(), { ask: 'quantity' }],
      [sampleView(), null],
      [{ available: true }, asking('line')],
      [null, asking('total')],
      [{ available: false, reason: 'noSuchReason' }, asking('sum')],
    ];
    for (const [bill, question] of broken as [BasketView, OpenQuestion][]) {
      for (const from of [0, -1, 3.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(openAnswer(bill, question, null, from).text).toMatch(/^[A-Z].+\.$/);
      }
    }
  });
});

describe('[F02] the exact words of the main answers', () => {
  const sample = sampleView();
  const total = 'Your current total is one thousand one hundred forty rupees.';
  const unchanged = `The bill has not changed. ${total}`;
  const wholeBill =
    'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees. Tea, one box, one hundred sixty rupees.';

  it('[F02] the whole sample bill read out, each line in one breath, and the total after them', () => {
    expect(openAnswer(sample, asking('line'), null)).toEqual({
      text: `${wholeBill} ${total}`,
      next: null,
    });
  });

  it('[F02] the whole bill with the rice offer applied names the discount with its line', () => {
    expect(said(reducedView(), 'line')).toContain(
      'Rice, one bag, three hundred sixty rupees, after a discount of forty rupees.',
    );
  });

  it('[F02] any discount on any item: the offer on the rice is told, as one that is not on the bill yet, by an open question, by key 5 and of the rice alone', () => {
    const offered =
      'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.';
    expect(said(sample, 'discount')).toBe(offered);
    expect(queryAnswer(sample, { field: 'discount' })).toBe(offered);
    expect(queryAnswer(sample, { field: 'discount', lineId: lineIdOf(SKU.rice) })).toBe(offered);
    expect(said(sample, 'offer')).toBe(offered);
    expect(said(sample, 'discount', 'discounted')).toBe(offered);
  });

  it('[F02] with the offer applied it is a discount, not a second one', () => {
    const bill = reducedView();
    expect(said(bill, 'discount')).toBe('Rice has a discount of forty rupees.');
    expect(said(bill, 'offer')).toBe(
      'The offer on rice is already on your bill, as a discount of forty rupees.',
    );
  });

  it('[F02] which items have a discount is answered as any discount on any item is: every discount, then every offer that waits, each named as what it is', () => {
    const bill = breadReducedView();
    const both =
      'Bread has a discount of ten rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.';
    expect(said(bill, 'discount', 'discounted')).toBe(both);
    expect(said(bill, 'discount')).toBe(both);
    for (const [name, each] of BILLS) {
      const [discounted, all] = (['discounted', 'all'] as const).map((of) =>
        openAnswer(each, asking('discount', of), null),
      );
      expect(discounted, name).toEqual(all);
    }
  });

  it('[F02] every other question about the discounted items is about those alone, also while an offer waits', () => {
    const bill = breadReducedView();
    expect(said(bill, 'itemCount', 'discounted')).toBe(
      'One item on your bill has a discount. Bread has a discount of ten rupees.',
    );
    expect(said(bill, 'line', 'discounted')).toBe(
      'Bread, one loaf, ninety rupees, after a discount of ten rupees.',
    );
    const price =
      'The line price of bread is ninety rupees, for one loaf, after a discount of ten rupees.';
    expect(said(bill, 'linePrice', 'discounted')).toBe(price);
    expect(said(bill, 'sum', 'discounted')).toBe(price);
  });

  it('[F02] no discount and no offer waiting is said of the bill, and claims nothing about the rest of the store', () => {
    const bill = view({ lines: [line(SKU.bread), line(SKU.tea)] });
    expect(said(bill, 'discount')).toBe('No item discount is listed on your bill.');
    expect(said(bill, 'offer')).toBe('The store has no offer for the items on your bill.');
  });

  it("[F02] with the store's list unreadable: what is on the bill, and that the offers cannot be checked", () => {
    const unknown = "The store's offers cannot be checked right now.";
    expect(said(sampleView({ store: null }), 'discount')).toBe(
      `Every item on your bill is at its full price now. ${unknown}`,
    );
    expect(said(reducedView({ store: null }), 'discount')).toBe(
      `Rice has a discount of forty rupees. ${unknown}`,
    );
    expect(said(sampleView({ store: null }), 'offer', 'named', [SKU.bread])).toBe(
      `Bread is at its full price on your bill. ${unknown}`,
    );
  });

  it('[F02] the ask of the cashier follows the offer it is about, also with other items after it', () => {
    expect(said(sample, 'discount', 'named', [SKU.rice, SKU.filterCoffee])).toBe(
      'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it. Filter coffee is not on your bill. The store has no offer for it.',
    );
    expect(said(nineLineView(), 'offer')).toBe(
      'Rice has an offer of forty rupees off, which is not on your bill yet. Honey has an offer of twenty rupees off, which is not on your bill yet. You can ask the cashier for them.',
    );
    expect(said(sampleView({ state: 'CLOSED' }), 'offer')).toBe(
      'Rice has an offer of forty rupees off, which is not on your bill.',
    );
  });

  it('[F02] how many items: the different ones and the units', () => {
    expect(said(sample, 'itemCount')).toBe(
      'Four different items are on your bill, five units in all.',
    );
    expect(said(sample, 'unitCount')).toBe(said(sample, 'itemCount'));
    expect(said(view({ lines: [line(SKU.rice), line(SKU.tea)] }), 'itemCount')).toBe(
      'Two different items are on your bill, one of each.',
    );
    expect(said(view({ lines: [line(SKU.coffee, { quantity: 2 })] }), 'itemCount')).toBe(
      'One item is on your bill. Instant coffee, two packets.',
    );
    expect(said(view(), 'itemCount')).toBe('No items are on the bill.');
  });

  it('[F02] a count above ninety-nine is said in words', () => {
    const lines = [SKU.coffee, SKU.rice, SKU.tea].map((sku) => line(sku, { quantity: 99 }));
    expect(said(view({ lines }), 'unitCount')).toBe(
      'Three different items are on your bill, two hundred ninety seven units in all.',
    );
  });

  it('[F02] the total without the bread, with one coffee, and with the rice offer: would be, unchanged, and the total now', () => {
    expect(said(sample, 'totalIfRemoved', 'named', [SKU.bread])).toBe(
      `Without bread, your total would be one thousand forty rupees. ${unchanged}`,
    );
    expect(said(sample, 'totalIfQuantity', 'named', [SKU.coffee], 1)).toBe(
      `With one packet of instant coffee, your total would be nine hundred rupees. ${unchanged}`,
    );
    expect(said(sample, 'totalIfChange', 'named', [SKU.coffee], -1)).toBe(
      said(sample, 'totalIfQuantity', 'named', [SKU.coffee], 1),
    );
    expect(said(sample, 'totalIfOffer', 'named', [SKU.rice])).toBe(
      `With the offer on rice, your total would be one thousand one hundred rupees. ${unchanged}`,
    );
    expect(said(sample, 'totalIfOffer')).toBe(said(sample, 'totalIfOffer', 'named', [SKU.rice]));
    expect(said(sample, 'totalIfQuantity', 'named', [SKU.filterCoffee], 1)).toBe(
      `With one packet of filter coffee added, your total would be one thousand four hundred rupees. ${unchanged}`,
    );
  });

  it('[F02] a change that is not possible, that changes nothing or that cannot be worked out gives a plain sentence and no would-be total', () => {
    const change = (bill: BasketView, number: number, sku: string = SKU.coffee): string =>
      said(bill, 'totalIfChange', 'named', [sku], number);
    expect(change(sample, -3)).toBe('A quantity must be from zero to ninety-nine.');
    expect(change(sample, 98)).toBe('A quantity must be from zero to ninety-nine.');
    expect(said(sample, 'totalIfQuantity', 'named', [SKU.coffee], 2)).toBe(
      `The register already shows two packets of instant coffee. ${total}`,
    );
    expect(change(sampleView({ pricesComplete: false }), -1)).toBe(
      "I can't work that out, because the price information is incomplete.",
    );
    expect(change(sampleView({ discountsComplete: false }), -1)).toBe(
      "I can't work that out, because the discount information is incomplete.",
    );
    expect(change(sampleView({ state: 'CLOSED' }), -1)).toBe(
      'The checkout is closed, so the bill cannot change now.',
    );
    // The lines do not add up to the total the register gives, or one of them misses a value.
    const cannot = "I can't work that out right now.";
    expect(change(sampleView({ totalPaise: 114_001 }), -1)).toBe(cannot);
    for (const field of [
      'quantity',
      'unitPricePaise',
      'linePricePaise',
      'discountPaise',
    ] as const) {
      expect(change(viewMissing(field), -1)).toBe(cannot);
    }
    expect(said(sample, 'totalIfRemoved', 'named', [SKU.filterCoffee])).toBe(
      `Filter coffee is not on your bill. ${total}`,
    );
    expect(said(sample, 'totalIfOffer', 'named', [SKU.bread])).toBe(
      `The store has no offer for bread. ${total}`,
    );
  });

  it("[F02] the price of the filter coffee, which is not on the bill: that it is not, and the store's price", () => {
    expect(said(sample, 'unitPrice', 'named', [SKU.filterCoffee])).toBe(
      "Filter coffee is not on your bill. The store's price is two hundred sixty rupees for one packet.",
    );
    expect(said(sample, 'onBill', 'named', [SKU.filterCoffee])).toBe(
      'Filter coffee is not on your bill. The store has it in a 200 g packet, at two hundred sixty rupees for one packet.',
    );
    expect(said(sample, 'size', 'named', [SKU.filterCoffee])).toBe(
      'Filter coffee is not on your bill. It comes in a 200 g packet.',
    );
    const offered = sampleView({ store: [storeItem(SKU.filterCoffee, { offerPaise: 1_000 })] });
    expect(said(offered, 'unitPrice', 'named', [SKU.filterCoffee])).toBe(
      "Filter coffee is not on your bill. The store's price is two hundred sixty rupees for one packet, before an offer of ten rupees off.",
    );
    expect(said(offered, 'offer', 'named', [SKU.filterCoffee])).toBe(
      'Filter coffee is not on your bill. The store has an offer of ten rupees off for it.',
    );
  });

  it('[F02] an item nobody knows, alone and among others', () => {
    const unknown = "I can't find that item on your bill or in the store's list.";
    for (const ask of ['onBill', 'quantity', 'unitPrice', 'totalIfRemoved'] as const) {
      expect(openAnswer(sample, { ...asking(ask, 'named'), items: [] }, null).text).toBe(unknown);
      expect(
        openAnswer(sample, { ...asking(ask, 'named'), items: [NOBODY_KNOWS] }, null).text,
      ).toBe(unknown);
    }
    const both = { ...asking('quantity', 'named'), items: [keyOf(SKU.tea), NOBODY_KNOWS] };
    expect(openAnswer(sample, both, null).text).toBe(
      "Tea, one box. I can't find one of those items on your bill or in the store's list.",
    );
  });

  it('[F02] no data: what the call can tell, and only what it can tell now', () => {
    const lead = "I don't have that information. I can tell you what is on your bill, the sizes";
    expect(said(sample, 'noData')).toBe(`${lead}, the prices and the discounts.`);
    expect(said(sampleView({ discountsComplete: false }), 'noData')).toBe(
      `${lead} and the prices.`,
    );
  });

  it('[F02] an item on the bill, taken off it, and scanned again', () => {
    const removed = OPEN_BILLS['bread removed'];
    const again = OPEN_BILLS['bread removed and scanned again'];
    expect(said(sample, 'onBill', 'named', [SKU.coffee])).toBe(
      'Instant coffee is on your bill, two packets.',
    );
    expect(said(removed, 'onBill', 'named', [SKU.bread])).toBe('Bread was taken off your bill.');
    expect(said(removed, 'line', 'removed')).toBe('Bread was taken off your bill.');
    expect(said(removed, 'itemCount', 'removed')).toBe('One item was taken off your bill, bread.');
    expect(said(again, 'line', 'removed')).toBe(
      'Bread was removed and added again. One loaf is on the register.',
    );
    expect(said(again, 'onBill', 'named', [SKU.bread])).toBe('Bread is on your bill, one loaf.');
  });

  it('[F02] an empty scope and an empty bill have true sentences of their own', () => {
    expect(said(sample, 'line', 'removed')).toBe('No item was taken off your bill.');
    expect(said(view({ lines: [line(SKU.tea)] }), 'line', 'several')).toBe(
      'Every item on the bill has a quantity of one.',
    );
    expect(said(view({ lines: [line(SKU.tea)] }), 'line', 'discounted')).toBe(
      'No item discount is listed on your bill.',
    );
    expect(said(view({ lines: [line(SKU.tea)] }), 'line', 'offered')).toBe(
      'The store has no offer for the items on your bill.',
    );
    const whole = view({ lines: Object.values(SKU).map((sku) => line(sku)) });
    expect(said(whole, 'line', 'store')).toBe("Every item in the store's list is on your bill.");
    expect(said(view(), 'line')).toBe(
      'No items are on the bill. Your current total is zero rupees.',
    );
    for (const ask of ['quantity', 'discount', 'offer', 'dearest', 'totalIfRemoved'] as const) {
      expect(said(view(), ask)).toBe('No items are on the bill.');
    }
  });

  it('[F02] what else the store has, and one fact of each item', () => {
    expect(said(sample, 'onBill', 'store')).toBe(
      'The store also has one item that is not on your bill. Filter coffee, a 200 g packet, two hundred sixty rupees for one packet.',
    );
    expect(said(sample, 'quantity')).toBe(
      'Instant coffee, two packets. Rice, one bag. Bread, one loaf. Tea, one box.',
    );
    expect(said(sample, 'unitPrice', 'named', [SKU.rice, SKU.tea])).toBe(
      'These are the unit prices. Rice, four hundred rupees for one bag. Tea, one hundred sixty rupees for one box.',
    );
  });

  it('[F02] a sum over some items, and none when a part is missing', () => {
    const both = [SKU.coffee, SKU.rice];
    expect(said(sample, 'sum', 'named', both)).toBe(
      'Instant coffee and rice cost eight hundred eighty rupees together.',
    );
    expect(said(sample, 'sum')).toBe(total);
    expect(said(viewMissing('linePricePaise'), 'sum', 'named', [SKU.rice, SKU.bread])).toBe(
      'What rice and bread cost together is unavailable right now.',
    );
    expect(said(sample, 'sum', 'named', [SKU.rice, SKU.tea, SKU.filterCoffee])).toBe(
      'Filter coffee is not on your bill. Rice and tea cost five hundred sixty rupees together.',
    );
  });

  it('[F02] dearest, cheapest and most units, with ties, and which price is compared', () => {
    expect(said(sample, 'dearest')).toBe(
      'The highest line price on your bill is four hundred eighty rupees, for two packets of instant coffee.',
    );
    expect(said(sample, 'cheapest')).toBe(
      'The lowest line price on your bill is one hundred rupees, for one loaf of bread.',
    );
    expect(said(sample, 'mostUnits')).toBe(
      'Instant coffee has the largest quantity on your bill, two packets.',
    );
    const ties = view({
      lines: [line(SKU.bread, { quantity: 4 }), line(SKU.rice), line(SKU.tea, { quantity: 4 })],
    });
    expect(said(ties, 'cheapest')).toBe(
      'The lowest line price on your bill is four hundred rupees, for four loaves of bread and for one bag of rice.',
    );
    expect(said(ties, 'mostUnits')).toBe(
      'Bread and tea have the largest quantity on your bill, four each.',
    );
    expect(said(sample, 'dearest', 'named', [SKU.tea, SKU.filterCoffee])).toBe(
      'Filter coffee is not on your bill. Of these items, the highest unit price is two hundred sixty rupees, for one packet of filter coffee.',
    );
    const two = view({ lines: [line(SKU.coffee), line(SKU.rice), line(SKU.bread)] });
    expect(said(two, 'cheapest', 'store')).toBe(
      "Of the store's items that are not on your bill, the lowest unit price is one hundred sixty rupees, for one box of tea.",
    );
  });

  it('[F02] the total before the discounts, and what they come to', () => {
    const bill = reducedView();
    const now = 'Your current total is one thousand one hundred rupees.';
    expect(said(bill, 'totalBeforeDiscounts')).toBe(
      `Before discounts, your bill comes to one thousand one hundred forty rupees. Discounts take off forty rupees in all. ${now}`,
    );
    expect(said(bill, 'discountsTotal')).toBe('Discounts take forty rupees off your bill in all.');
    expect(said(sample, 'totalBeforeDiscounts')).toBe(
      `Every item on your bill is at its full price now. ${total}`,
    );
  });

  it('[F02] the total, the latest changes and the status are the answers there were, word for word', () => {
    for (const [, bill] of BILLS) {
      for (const of of QUESTION_SCOPES) {
        expect(said(bill, 'total', of)).toBe(queryAnswer(bill, { field: 'total' }));
        expect(said(bill, 'changes', of)).toBe(queryAnswer(bill, { field: 'changes' }));
        for (const each of [null, request('DELIVERED'), request('VERIFIED')]) {
          expect(openAnswer(bill, asking('status', of), each).text).toBe(
            requestStatusAnswer(each, bill),
          );
        }
      }
    }
  });
});

describe('[F05] the bill read aloud', () => {
  it('[F05] a line by its name, how many, the line price and the discount; a missing value costs that value alone', () => {
    const bill = sampleView();
    const words = (of: LineFacts, facts = bill): string => lineWords(facts, of);
    expect(words(line(SKU.coffee, { quantity: 2 }))).toBe(
      'Instant coffee, two packets, four hundred eighty rupees.',
    );
    expect(words(line(SKU.rice, { discountPaise: 4_000 }))).toBe(
      'Rice, one bag, three hundred sixty rupees, after a discount of forty rupees.',
    );
    expect(words({ ...line(SKU.bread), linePricePaise: Number.NaN })).toBe(
      'Bread, one loaf, price unavailable.',
    );
    expect(words({ ...line(SKU.bread), quantity: Number.NaN })).toBe(
      'Bread, quantity and price unavailable.',
    );
    expect(words(line(SKU.bread), sampleView({ pricesComplete: false }))).toBe(
      'Bread, one loaf, price unavailable.',
    );
  });

  it('[F05] nine lines are read as six and three, with the total only at the end, by both ways to ask for it', () => {
    const bill = nineLineView();
    const words = bill.lines.map((each) => lineWords(bill, each));
    const first = { text: words.slice(0, 6).join(' '), next: 6 };
    const total =
      'Your current total is one thousand seven hundred ninety six rupees and fifty paise.';
    const rest = { text: `${words.slice(6).join(' ')} ${total}`, next: null };
    expect(billWords(bill)).toEqual(first);
    expect(billWords(bill, 6)).toEqual(rest);
    expect(first.text).not.toContain('total');
    expect(words).toHaveLength(9);
    expect(openAnswer(bill, asking('line'), null)).toEqual(first);
    expect(openAnswer(bill, asking('line'), null, 6)).toEqual(rest);
  });

  it('[F05] exactly six lines leave nothing for a second part; a place after the last line gives the total alone', () => {
    const bill = nineLineView();
    const lines = bill.lines.slice(0, 6);
    const six = { ...bill, lines, totalPaise: 150_000 };
    expect(billWords(six).next).toBeNull();
    expect(billWords(six).text).toMatch(/Your current total is .+\.$/);
    expect(billWords(six, 6)).toEqual({
      text: 'Your current total is one thousand five hundred rupees.',
      next: null,
    });
    expect(openAnswer(six, asking('quantity'), null, 12)).toEqual({
      text: 'That was the end of the list.',
      next: null,
    });
  });

  it('[F05] a list of another fact goes on after six in the same way, with its first words once', () => {
    const bill = nineLineView();
    const first = openAnswer(bill, asking('unitPrice'), null);
    const rest = openAnswer(bill, asking('unitPrice'), null, 6);
    expect(first.text).toMatch(/^These are the unit prices\. Instant coffee, .+ Salt, .+\.$/);
    expect(first.next).toBe(6);
    expect(rest).toEqual({
      text: 'Honey, two hundred rupees for one jar. Oats, one hundred eighty rupees for one box. Soap, forty rupees for one bar.',
      next: null,
    });
  });

  it('[F05] both are pure: the same facts give the same words, the facts are not changed, and no word depends on a question', () => {
    const freeze = <T>(value: T): T => {
      if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
        Object.freeze(value);
        Object.values(value).forEach(freeze);
      }
      return value;
    };
    const bill = freeze(nineLineView());
    const before = JSON.stringify(bill);
    const words = [
      billWords(bill),
      billWords(bill, 6),
      lineWords(bill, sampleLines()[0] as LineFacts),
    ];
    const again = [
      billWords(bill),
      billWords(bill, 6),
      lineWords(bill, sampleLines()[0] as LineFacts),
    ];
    expect(again).toEqual(words);
    expect(JSON.stringify(bill)).toBe(before);
    for (const { text } of [billWords(bill), billWords(bill, 6)]) {
      expect(text).not.toMatch(/\b(?:yes|no|I|you asked|these are|here is)\b/i);
    }
  });
});
