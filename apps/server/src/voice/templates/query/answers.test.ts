import type { LineId } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { BasketView, LineFacts, Question } from '../../../services/facade.js';
import { queryAnswer } from './index.js';
import {
  SKU,
  UNAVAILABLE,
  change,
  item,
  line,
  lineIdOf,
  sampleLines,
  sampleView,
  sizeLabel,
  view,
} from './test-support.js';

const FIELDS: readonly Question['field'][] = [
  'quantity',
  'size',
  'unitPrice',
  'linePrice',
  'total',
  'discount',
  'repeats',
  'changes',
];

const NUMBER_WORDS =
  /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|hundred|thousand|lakh|crore)\b/i;

const coffee = lineIdOf(SKU.coffee);
const rice = lineIdOf(SKU.rice);
const bread = lineIdOf(SKU.bread);

function ask(field: Question['field'], subject: BasketView, lineId?: LineId): string {
  return queryAnswer(subject, lineId === undefined ? { field } : { field, lineId });
}

/** The sample basket with the rice offer applied: rice ₹360, total ₹1,100. */
function withRiceOffer(parts: Parameters<typeof view>[0] = {}): ReturnType<typeof view> {
  const lines = sampleLines().map((entry) =>
    entry.item.sku === SKU.rice ? line(SKU.rice, { discountPaise: 4000, version: 2 }) : entry,
  );
  return view({ lines, ...parts });
}

describe('query answers: one line', () => {
  it('[T04] the unit price and the line price are two distinct answers', () => {
    const unit = ask('unitPrice', sampleView(), coffee);
    const total = ask('linePrice', sampleView(), coffee);

    expect(unit).toBe(
      'The unit price of instant coffee is two hundred forty rupees, for one packet.',
    );
    expect(total).toBe(
      'The line price of instant coffee is four hundred eighty rupees, for two packets.',
    );
    expect(unit).not.toContain('four hundred eighty');
    expect(total).not.toContain('two hundred forty');
  });

  it('[T04] a line price with a discount says the discount it includes', () => {
    expect(ask('linePrice', withRiceOffer(), rice)).toBe(
      'The line price of rice is three hundred sixty rupees, for one bag, after a discount of forty rupees.',
    );
  });

  it('[T04] a quantity question states the register quantity as a fact', () => {
    expect(ask('quantity', sampleView(), coffee)).toBe(
      'Instant coffee. Two packets are on the register.',
    );
    expect(ask('quantity', sampleView(), bread)).toBe('Bread. One loaf is on the register.');
    for (const subject of [sampleView(), withRiceOffer()]) {
      const words = ask('quantity', subject, coffee);
      expect(words).not.toMatch(/duplicate|mistake|twice|scanned/i);
    }
  });

  it('[F02] the size comes from the catalog, with its unit', () => {
    expect(ask('size', sampleView(), rice)).toBe('Rice comes in a 5 kg bag.');
    expect(ask('size', sampleView(), coffee)).toBe('Instant coffee comes in a 200 g packet.');
  });

  it('[F02] the size takes "an" before a number said with a vowel sound', () => {
    const sized = (size: string): string => {
      const custom = line(SKU.rice, { item: item(SKU.rice, { size: sizeLabel(size) }) });
      return ask('size', view({ lines: [custom] }), custom.lineId);
    };
    expect(sized('8 kg')).toBe('Rice comes in an 8 kg bag.');
    expect(sized('11 kg')).toBe('Rice comes in an 11 kg bag.');
    expect(sized('18 kg')).toBe('Rice comes in an 18 kg bag.');
    expect(sized('80 g')).toBe('Rice comes in an 80 g bag.');
    expect(sized('800 g')).toBe('Rice comes in an 800 g bag.');
    expect(sized('1 kg')).toBe('Rice comes in a 1 kg bag.');
    expect(sized('10 kg')).toBe('Rice comes in a 10 kg bag.');
    expect(sized('100 g')).toBe('Rice comes in a 100 g bag.');
    expect(sized('large')).toBe('Rice comes in a large bag.');
    expect(sized('extra large')).toBe('Rice comes in an extra large bag.');
  });

  it('[F02] a discount question about one line', () => {
    expect(ask('discount', withRiceOffer(), rice)).toBe('Rice has a discount of forty rupees.');
    expect(ask('discount', withRiceOffer(), bread)).toBe('No item discount is listed for bread.');
  });

  it('[F02] a line that left the bill is said to be gone, and a re-added one is told', () => {
    const removed = line(SKU.bread, { quantity: 0, version: 2 });
    const gone = view({
      lines: sampleLines().filter((entry) => entry.item.sku !== SKU.bread),
      removed: [removed],
    });
    for (const field of ['quantity', 'size', 'unitPrice', 'linePrice', 'discount'] as const) {
      expect(ask(field, gone, bread)).toBe('Bread is no longer on the bill.');
    }

    const again = line(SKU.bread, { lineId: lineIdOf(SKU.bread, 2) });
    const readded = view({
      lines: [...sampleLines().filter((entry) => entry.item.sku !== SKU.bread), again],
      removed: [removed],
    });
    expect(ask('quantity', readded, bread)).toBe(
      'Bread was removed and added again. One loaf is on the register.',
    );
    expect(ask('discount', readded, bread)).toBe(
      'Bread was removed and added again. No item discount is listed for bread.',
    );

    expect(ask('quantity', sampleView(), lineIdOf(SKU.filterCoffee))).toBe(
      'The item you asked about is not on the bill.',
    );
  });

  it('[F02] a line question without a line asks which item', () => {
    for (const field of ['quantity', 'size', 'unitPrice', 'linePrice'] as const) {
      expect(ask(field, sampleView())).toBe('Please say which item you mean.');
    }
  });
});

describe('query answers: the whole bill', () => {
  it('[F02] the total is the register total, in words', () => {
    expect(ask('total', sampleView())).toBe(
      'Your current total is one thousand one hundred forty rupees.',
    );
    const coffeeOne = sampleLines().map((entry) =>
      entry.item.sku === SKU.coffee ? line(SKU.coffee, { quantity: 1, version: 2 }) : entry,
    );
    expect(ask('total', view({ lines: coffeeOne }))).toBe(
      'Your current total is nine hundred rupees.',
    );
  });

  it('[F02] the total comes from the view, never from adding up the lines', () => {
    expect(ask('total', sampleView({ totalPaise: 86_000 }))).toBe(
      'Your current total is eight hundred sixty rupees.',
    );
  });

  it('[T03] an empty basket totals zero rupees', () => {
    expect(ask('total', view())).toBe(
      'No items are on the bill. Your current total is zero rupees.',
    );
  });

  it('[T03] amounts follow Indian numbering, from one lakh up, with paise', () => {
    expect(ask('total', sampleView({ totalPaise: 11_400_000 }))).toBe(
      'Your current total is one lakh fourteen thousand rupees.',
    );
    expect(ask('total', sampleView({ totalPaise: 1_234_567_890 }))).toBe(
      'Your current total is one crore twenty three lakh forty five thousand six hundred seventy eight rupees and ninety paise.',
    );
    expect(ask('total', sampleView({ totalPaise: 114_050 }))).toBe(
      'Your current total is one thousand one hundred forty rupees and fifty paise.',
    );
  });

  it('[T03] incomplete prices give no price and no total, never zero', () => {
    const incomplete = sampleView({ pricesComplete: false });
    expect(ask('total', incomplete)).toBe(
      'The total is unavailable, because the price information is incomplete.',
    );
    expect(ask('unitPrice', incomplete, coffee)).toBe(
      'The unit price of instant coffee is unavailable, because the price information is incomplete.',
    );
    expect(ask('linePrice', incomplete, coffee)).toBe(
      'The line price of instant coffee is unavailable, because the price information is incomplete.',
    );
    for (const words of [
      ask('total', incomplete),
      ask('total', view({ pricesComplete: false })),
      ask('unitPrice', incomplete, coffee),
      ask('linePrice', incomplete, coffee),
    ]) {
      expect(words).toContain('unavailable');
      expect(words).not.toMatch(/zero|rupee|paise|paisa/);
    }
  });

  it('[T03] incomplete discounts give no total, no line price and no discount claim', () => {
    const incomplete = withRiceOffer({ discountsComplete: false });
    expect(ask('total', incomplete)).toBe(
      'The total is unavailable, because the discount information is incomplete.',
    );
    expect(ask('linePrice', incomplete, rice)).toBe(
      'The line price of rice is unavailable, because the discount information is incomplete.',
    );
    expect(ask('discount', incomplete)).toBe(
      'Discounts are unavailable, because the discount information is incomplete.',
    );
    expect(ask('discount', incomplete, bread)).toBe(
      'The discount on bread is unavailable, because the discount information is incomplete.',
    );
    expect(ask('unitPrice', incomplete, coffee)).toBe(
      'The unit price of instant coffee is two hundred forty rupees, for one packet.',
    );
    for (const field of FIELDS) {
      expect(ask(field, incomplete, bread)).not.toContain('No item discount is listed');
      expect(ask(field, incomplete)).not.toContain('No item discount is listed');
    }
  });

  it('[F02] a discount question without a line lists every applied discount', () => {
    const lines = [
      line(SKU.coffee, { quantity: 2, discountPaise: 1250, version: 2 }),
      line(SKU.rice, { discountPaise: 4000, version: 2 }),
      line(SKU.bread),
    ];
    expect(ask('discount', view({ lines }))).toBe(
      'Instant coffee has a discount of twelve rupees and fifty paise. Rice has a discount of forty rupees.',
    );
    expect(ask('discount', withRiceOffer())).toBe('Rice has a discount of forty rupees.');
  });

  it('[F02] "No item discount is listed" needs an available view and complete discount data', () => {
    // The store's offer for the rice is not on the sample bill: it is told, as not applied yet.
    expect(ask('discount', sampleView())).toBe(
      'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
    );
    const noOffer = view({ lines: [line(SKU.coffee, { quantity: 2 }), line(SKU.bread)] });
    expect(ask('discount', noOffer)).toBe('No item discount is listed on your bill.');
    expect(ask('discount', { ...noOffer, store: null })).not.toContain(
      'No item discount is listed',
    );
    expect(ask('discount', sampleView({ discountsComplete: false }))).not.toContain(
      'No item discount is listed',
    );
    for (const unavailable of Object.values(UNAVAILABLE)) {
      expect(ask('discount', unavailable)).not.toContain('No item discount is listed');
      expect(ask('discount', unavailable, bread)).not.toContain('No item discount is listed');
    }
  });

  it('[F02] repeated quantities are stated as facts', () => {
    expect(ask('repeats', sampleView())).toBe('Instant coffee. Two packets are on the register.');
    const twoRepeated = [line(SKU.coffee, { quantity: 2 }), line(SKU.bread, { quantity: 3 })];
    expect(ask('repeats', view({ lines: twoRepeated }))).toBe(
      'Instant coffee. Two packets are on the register. Bread. Three loaves are on the register.',
    );
    expect(ask('repeats', view({ lines: [line(SKU.rice), line(SKU.tea)] }))).toBe(
      'Every item on the bill has a quantity of one.',
    );
    expect(ask('repeats', view())).toBe('No items are on the bill.');
  });
});

describe('query answers: latest changes', () => {
  const coffeeTwo = line(SKU.coffee, { quantity: 2 });
  const coffeeOne = line(SKU.coffee, { quantity: 1, version: 2 });
  const riceOffer = line(SKU.rice, { discountPaise: 4000, version: 2 });
  const breadOne = line(SKU.bread);
  const breadGone = line(SKU.bread, { quantity: 0, version: 2 });

  it('[F02] no change since the link is said in its own line', () => {
    expect(ask('changes', sampleView())).toBe(
      'No item on the bill has changed since you connected.',
    );
  });

  it('[F02] one change is told from the line before and after it', () => {
    const changes = [change(coffeeTwo, coffeeOne)];
    expect(ask('changes', sampleView({ changes }))).toBe(
      'Here is the latest change. Instant coffee changed from two packets to one packet.',
    );
  });

  it('[F02] at most three changes are spoken, oldest first, in neutral words', () => {
    const changes = [
      change(null, line(SKU.tea, { quantity: 2 }), 2),
      change(coffeeTwo, coffeeOne, 3),
      change(line(SKU.rice), riceOffer, 4, 'riceOffer'),
      change(breadOne, breadGone, 5),
    ];
    const words = ask('changes', sampleView({ changes }));
    expect(words).toBe(
      'Here are the latest changes, oldest first. Instant coffee changed from two packets to one packet. Rice now has a discount of forty rupees. Bread was removed from the bill.',
    );
    expect(words).not.toMatch(/sav(?:e|ed|ing)/i);
  });

  it('[F02] each kind of change has its own words', () => {
    const told = (before: LineFacts | null, after: LineFacts): string =>
      ask('changes', sampleView({ changes: [change(before, after)] })).replace(
        'Here is the latest change. ',
        '',
      );
    expect(told(null, line(SKU.tea))).toBe('One box of tea was added.');
    expect(told(null, line(SKU.tea, { quantity: 2 }))).toBe('Two boxes of tea were added.');
    expect(told(null, line(SKU.tea, { quantity: 0 }))).toBe(
      'Tea was added and then removed from the bill.',
    );
    expect(told(breadOne, breadGone)).toBe('Bread was removed from the bill.');
    expect(told(riceOffer, line(SKU.rice, { version: 3 }))).toBe('Rice no longer has a discount.');
    expect(told(line(SKU.rice), line(SKU.rice, { quantity: 2, discountPaise: 4000 }))).toBe(
      'Rice changed from one bag to two bags. Rice now has a discount of forty rupees.',
    );
    expect(told(breadOne, line(SKU.bread, { version: 2 }))).toBe('Bread was updated.');
  });

  it('[F02] a discount change is not told as an amount while discount data are incomplete', () => {
    const changes = [change(line(SKU.rice), riceOffer, 2, 'riceOffer')];
    expect(ask('changes', sampleView({ changes, discountsComplete: false }))).toBe(
      'Here is the latest change. Rice was updated.',
    );
  });
});

describe('query answers: unavailable facts', () => {
  it('[T13] an unavailable view gives no amount and no quantity, and says why', () => {
    const reasons = {
      notLinked: 'because this call is not connected to a bill.',
      stale: 'because the register has stopped sending updates.',
      gap: 'because some updates from the register were missed.',
    } as const;
    for (const [reason, because] of Object.entries(reasons)) {
      const unavailable: BasketView = { available: false, reason: reason as keyof typeof reasons };
      for (const field of FIELDS) {
        for (const words of [ask(field, unavailable), ask(field, unavailable, coffee)]) {
          expect(words).toContain('unavailable right now');
          expect(words.endsWith(because)).toBe(true);
          expect(words).not.toMatch(NUMBER_WORDS);
          expect(words).not.toMatch(/\d|rupee|paise|paisa/);
        }
      }
    }
    expect(ask('total', UNAVAILABLE.stale)).toBe(
      'The total is unavailable right now, because the register has stopped sending updates.',
    );
  });

  it('[T03] a value that is not an amount is never spoken, and nothing is guessed', () => {
    const broken = {
      ...line(SKU.coffee, { quantity: 2 }),
      unitPricePaise: -1,
      linePricePaise: 0.5,
    };
    const subject = view({ lines: [broken], totalPaise: Number.NaN });
    expect(ask('unitPrice', subject, coffee)).toBe(
      'The unit price of instant coffee is unavailable right now.',
    );
    expect(ask('linePrice', subject, coffee)).toBe(
      'The line price of instant coffee is unavailable right now.',
    );
    expect(ask('total', subject)).toBe('The total is unavailable right now.');

    const tooMany = line(SKU.coffee, { quantity: 150 });
    expect(ask('quantity', view({ lines: [tooMany] }), coffee)).toBe(
      'The quantity of instant coffee is unavailable right now.',
    );
    expect(ask('repeats', view({ lines: [tooMany] }))).toBe(
      'Item quantities are unavailable right now.',
    );
  });

  it('[T04] the answers never throw, whatever they are given', () => {
    const odd: unknown[] = [
      { available: true },
      { available: true, lines: null, removed: null, changes: null },
      { available: false },
      { available: false, reason: 'unknown' },
      null,
      undefined,
    ];
    for (const subject of odd) {
      for (const field of [...FIELDS, 'status', 'nonsense']) {
        const question = { field, lineId: coffee } as unknown as Question;
        expect(() => queryAnswer(subject as BasketView, question)).not.toThrow();
        expect(typeof queryAnswer(subject as BasketView, question)).toBe('string');
      }
    }
    expect(queryAnswer(sampleView(), { field: 'nonsense' } as unknown as Question)).toBe(
      'I cannot answer that right now.',
    );
  });
});
