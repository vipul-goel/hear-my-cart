import type { Sku } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import type {
  BasketFacts,
  BasketView,
  FactsUnavailableReason,
  LineFacts,
  Question,
} from '../../../../src/services/facade.js';
import { queryAnswer } from '../../../../src/voice/templates/query/index.js';
import {
  createFakeFacades,
  type FakeFacades,
  type FakeLineSeed,
} from '../../../../../../tests/support/fake-facade/index.js';
import {
  NO_ITEM_DISCOUNT,
  RICE_SIZE,
  TEA_SIZE,
  expectInstantCoffeePrices,
  expectNoAmount,
  inWords,
  names,
  normalised,
} from './spoken.js';

/*
 * The answers to questions about the bill, rendered from the call's view of its basket. The fake
 * facades stand in for the register: the test changes the basket as the cashier would and reads
 * the view again for every answer, as the call does.
 */

const START_MS = 1_000_000;

function facadesWith(options: { readonly lines?: readonly FakeLineSeed[] } = {}): FakeFacades {
  const clock = createFakeScheduler(START_MS);
  return createFakeFacades(
    options.lines === undefined ? { clock } : { clock, lines: options.lines },
  );
}

function lineOf(facades: FakeFacades, sku: Sku): LineFacts {
  const line = facades.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line;
}

function facts(view: BasketView): BasketFacts {
  if (!view.available) throw new Error(`The view is unavailable: ${view.reason}.`);
  return view;
}

function answer(facades: FakeFacades, question: Question): string {
  return queryAnswer(facades.query.view(), question);
}

/** Every question with an amount or a count to say, about instant coffee or the whole bill. */
function factualQuestions(
  coffee: LineFacts,
  rice: LineFacts,
): readonly (readonly [string, Question])[] {
  return [
    ['the total', { field: 'total' }],
    ['the unit price', { field: 'unitPrice', lineId: coffee.lineId }],
    ['the line price', { field: 'linePrice', lineId: coffee.lineId }],
    ['the quantity', { field: 'quantity', lineId: coffee.lineId }],
    ['the discounts', { field: 'discount' }],
    ['the rice discount', { field: 'discount', lineId: rice.lineId }],
  ];
}

const VIEW_GONE: readonly Exclude<FactsUnavailableReason, 'notLinked'>[] = ['gap', 'stale'];

describe('[T04] unit price and line price', () => {
  it('[T04] the unit price and the line price of instant coffee are distinct answers', () => {
    const facades = facadesWith();
    const coffee = lineOf(facades, 'COF-I');
    const unit = answer(facades, { field: 'unitPrice', lineId: coffee.lineId });
    const line = answer(facades, { field: 'linePrice', lineId: coffee.lineId });
    expectInstantCoffeePrices(unit, line);
  });
});

describe('[T03] the total', () => {
  it('[T03] the total is read from the current basket every time it is asked', () => {
    const facades = facadesWith();
    expect(normalised(answer(facades, { field: 'total' }))).toContain(inWords(114_000));

    facades.register.setQuantity('BRD', 2);
    const afterBread = normalised(answer(facades, { field: 'total' }));
    expect(afterBread).toContain(inWords(124_000));
    expect(afterBread).not.toContain(inWords(114_000));

    facades.register.setQuantity('COF-I', 1);
    const afterCoffee = normalised(answer(facades, { field: 'total' }));
    expect(afterCoffee).toContain(inWords(100_000));
    expect(afterCoffee).not.toContain(inWords(124_000));
  });

  it('[T03] an empty basket with complete data totals zero rupees', () => {
    const facades = facadesWith({ lines: [] });
    expect(facts(facades.query.view()).totalPaise).toBe(0);
    expect(normalised(answer(facades, { field: 'total' }))).toContain('zero rupees');
  });

  it('[T03] a total of one lakh or more is spoken in words with Indian numbering and no digit', () => {
    const skus: readonly Sku[] = ['COF-I', 'RIC', 'BRD', 'TEA', 'COF-F'];
    const facades = facadesWith({ lines: skus.map((sku) => ({ sku, quantity: 99 })) });
    expect(facts(facades.query.view()).totalPaise).toBe(11_484_000);

    const total = answer(facades, { field: 'total' });
    expect(normalised(total)).toContain(inWords(11_484_000));
    expect(total).toMatch(/\blakh\b/i);
    expect(total).not.toMatch(/\p{Nd}/u);
  });

  it.each(VIEW_GONE)(
    '[T03] with the view unavailable (%s), no total, price or count is spoken and nothing is zero',
    (reason) => {
      const facades = facadesWith();
      const coffee = lineOf(facades, 'COF-I');
      const questions = factualQuestions(coffee, lineOf(facades, 'RIC'));
      facades.register.setAvailability(reason);
      const view = facades.query.view();
      expect(view).toEqual({ available: false, reason });
      for (const [what, question] of questions) {
        expectNoAmount(queryAnswer(view, question), what);
      }
      // Two packets of instant coffee are on the register, but that fact is withheld too.
      expect(
        queryAnswer(view, { field: 'quantity', lineId: coffee.lineId }),
        'the quantity is not stated',
      ).not.toMatch(/\btwo\b/i);
    },
  );

  it('[T03] before the call has a basket, the total is spoken as unavailable, never as zero', () => {
    const facades = createFakeFacades({ clock: createFakeScheduler(START_MS), start: 'unpaired' });
    const view = facades.query.view();
    expect(view).toEqual({ available: false, reason: 'notLinked' });
    expectNoAmount(queryAnswer(view, { field: 'total' }), 'the total');
  });

  it('[T03] with incomplete price data, the total and the prices are spoken as unavailable, never as zero', () => {
    const facades = facadesWith();
    const coffee = lineOf(facades, 'COF-I');
    facades.register.setCompleteness({ prices: false, discounts: true });
    const view = facades.query.view();
    expect(facts(view).pricesComplete).toBe(false);
    expectNoAmount(queryAnswer(view, { field: 'total' }), 'the total');
    expectNoAmount(
      queryAnswer(view, { field: 'unitPrice', lineId: coffee.lineId }),
      'the unit price',
    );
    expectNoAmount(
      queryAnswer(view, { field: 'linePrice', lineId: coffee.lineId }),
      'the line price',
    );
  });
});

describe('[T03] discounts', () => {
  it('[T03] with fresh and complete discount data and no discount on the bill, "No item discount is listed" is said', () => {
    // The store has an offer on the rice alone, and the rice is not on this bill.
    const facades = facadesWith({
      lines: [
        { sku: 'COF-I', quantity: 2 },
        { sku: 'BRD', quantity: 1 },
        { sku: 'TEA', quantity: 1 },
      ],
    });
    expect(facts(facades.query.view()).discountsComplete).toBe(true);
    expect(answer(facades, { field: 'discount' })).toMatch(NO_ITEM_DISCOUNT);
  });

  it('[T03] with an offer of the store for an item on the bill that is not applied, "No item discount is listed" is never said: the offer is, and that it is not on the bill', () => {
    const facades = facadesWith();
    const rice = lineOf(facades, 'RIC');
    expect(rice.discountPaise).toBe(0);
    for (const question of [
      { field: 'discount' },
      { field: 'discount', lineId: rice.lineId },
    ] as const) {
      const words = answer(facades, question);
      expect(words).not.toMatch(NO_ITEM_DISCOUNT);
      expect(names(words, 'rice'), words).toBe(true);
      expect(normalised(words)).toContain(inWords(4000));
      expect(words).toMatch(/\bnot on your bill yet\b/i);
    }
  });

  it('[T03] with incomplete discount data, "No item discount is listed" is never said and no zero is spoken', () => {
    const facades = facadesWith();
    const rice = lineOf(facades, 'RIC');
    facades.register.setCompleteness({ prices: true, discounts: false });
    const view = facades.query.view();
    expect(facts(view).discountsComplete).toBe(false);
    for (const question of [
      { field: 'discount' },
      { field: 'discount', lineId: rice.lineId },
    ] as const) {
      const words = queryAnswer(view, question);
      expect(words).not.toMatch(NO_ITEM_DISCOUNT);
      expectNoAmount(words, 'the discounts');
    }
  });

  it.each(VIEW_GONE)(
    '[T03] with the view unavailable (%s), "No item discount is listed" is never said',
    (reason) => {
      const facades = facadesWith();
      const rice = lineOf(facades, 'RIC');
      facades.register.setAvailability(reason);
      const view = facades.query.view();
      expect(queryAnswer(view, { field: 'discount' })).not.toMatch(NO_ITEM_DISCOUNT);
      expect(queryAnswer(view, { field: 'discount', lineId: rice.lineId })).not.toMatch(
        NO_ITEM_DISCOUNT,
      );
    },
  );

  it('[F02] a discount question without an item lists every applied discount', () => {
    const facades = facadesWith();
    facades.register.setDiscount('RIC', 4000);
    const words = answer(facades, { field: 'discount' });
    expect(names(words, 'rice'), words).toBe(true);
    expect(normalised(words)).toContain(inWords(4000));
    expect(words).not.toMatch(NO_ITEM_DISCOUNT);
  });
});

describe('[F02] size', () => {
  it('[F02] the size of a line is the size its catalog item gives', () => {
    const facades = facadesWith();
    expect(answer(facades, { field: 'size', lineId: lineOf(facades, 'RIC').lineId })).toMatch(
      RICE_SIZE,
    );
    expect(answer(facades, { field: 'size', lineId: lineOf(facades, 'TEA').lineId })).toMatch(
      TEA_SIZE,
    );
  });
});

describe('[F02] latest changes', () => {
  it('[F02] the latest-changes answer speaks the last three changes and none before them', () => {
    const facades = facadesWith();
    facades.register.scan('COF-F');
    facades.register.setQuantity('BRD', 2);
    facades.register.setQuantity('TEA', 3);
    facades.register.setDiscount('RIC', 4000);
    facades.register.setQuantity('COF-I', 1);

    const words = answer(facades, { field: 'changes' });
    for (const named of ['tea', 'rice', 'instant coffee']) {
      expect(names(words, named), `${named} is among the last three changes: ${words}`).toBe(true);
    }
    for (const older of ['filter coffee', 'bread']) {
      expect(names(words, older), `${older} changed before the last three: ${words}`).toBe(false);
    }
  });
});
