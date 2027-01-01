import { describe, expect, it } from 'vitest';

import { APPLIED, HOW_TO_CHANGE, NOTHING_SCANNED, type OpeningBill } from './helpers/index.js';
import {
  BLAMING,
  ITEMS,
  audit,
  factsOf,
  isReading,
  justLinked,
  numberIn,
  problemsOf,
  scanAll,
  tellingsOf,
  type BillShown,
  type Listening,
  type SaidLine,
} from './reading-support.js';

/*
 * A shopper who says nothing after the link (docs/TEST_PLAN.md, T05; docs/FEATURES.md, F03). What
 * they were told, put together from the sentences alone, is the bill on the register's screen: every
 * item, how many, what they cost, the discount and the total, each told once and right at the time.
 */

const { coffee, filterCoffee, rice, bread, tea } = ITEMS;

/** Everything has been said, and what was told is the bill. */
async function expectBillKnown({ cashier, ear }: Listening): Promise<void> {
  await ear.quiet();
  audit(ear, cashier.bill());
  for (const line of ear.since(0)) expect(line, 'neutral').not.toMatch(BLAMING);
}

describe('[T05] the words that the checks here read', () => {
  const at = (text: string, bills: readonly BillShown[] = []): SaidLine => ({
    text,
    cut: false,
    bills,
  });
  const bill = (items: Record<string, readonly [number, number, number]>, totalPaise: number) => ({
    items: new Map(
      Object.entries(items).map(([name, [quantity, pricePaise, discountPaise]]) => [
        name,
        { quantity, pricePaise, discountPaise },
      ]),
    ),
    totalPaise,
  });

  it('[T05] numbers and amounts are read as they are said', () => {
    expect(numberIn('ninety nine')).toBe(99);
    expect(numberIn('one thousand one hundred forty')).toBe(1_140);
    expect(numberIn('thirty nine thousand six hundred')).toBe(39_600);
    expect(numberIn('two lakh three thousand')).toBe(203_000);
  });

  it('[T05] an amount, a count and a discount belong to the item that is named before them', () => {
    const { items } = factsOf(
      'Instant coffee, two packets now, four hundred eighty rupees, and rice, three hundred sixty rupees now, after a discount of forty rupees, but bread and tea were taken off your bill.',
    );
    expect(Object.fromEntries(items)).toEqual({
      'Instant coffee': { quantity: 2, pricePaise: 48_000, discountPaise: 0 },
      Rice: { quantity: 1, pricePaise: 36_000, discountPaise: 4_000 },
      Bread: { quantity: 0, pricePaise: null, discountPaise: null },
      Tea: { quantity: 0, pricePaise: null, discountPaise: null },
    });
    expect(
      Object.fromEntries(
        factsOf('Rice now has a discount of forty rupees. It costs three hundred sixty rupees now.')
          .items,
      ),
    ).toEqual({ Rice: { quantity: 1, pricePaise: 36_000, discountPaise: 4_000 } });
  });

  it('[T05] a wrong amount, a fact told twice and a fact left out are each found', () => {
    const shown = bill({ Bread: [1, 10_000, 0], Tea: [1, 16_000, 0] }, 26_000);
    const breadTold = at('Bread, four hundred grams, one hundred rupees.', [shown]);
    const teaTold = at('Tea, two hundred fifty grams, one hundred sixty rupees.', [shown]);
    const total = at('Your current total is two hundred sixty rupees.', [shown]);
    expect(problemsOf([breadTold, teaTold, total], shown).problems).toEqual([]);
    expect(problemsOf([breadTold, total], shown).problems).toHaveLength(1);
    expect(problemsOf([breadTold, teaTold], shown).problems).toHaveLength(1);
    expect(problemsOf([breadTold, teaTold, breadTold, total], shown).problems).toHaveLength(1);
    expect(problemsOf([breadTold, { ...teaTold, cut: true }, total], shown).problems).toHaveLength(
      1,
    );
    const wrong = at('Bread, four hundred grams, two hundred rupees.', [shown]);
    expect(problemsOf([wrong, teaTold, total], shown).problems.length).toBeGreaterThan(0);
  });
});

describe('[T05][F03] a shopper who says nothing knows the bill', () => {
  it.each<readonly [string, OpeningBill]>([
    ['the sample bill', 'sample'],
    ['one item', [{ item: bread, quantity: 1 }]],
    [
      'every item of the store',
      [
        { item: coffee, quantity: 3 },
        { item: filterCoffee, quantity: 1 },
        { item: rice, quantity: 2 },
        { item: bread, quantity: 4 },
        { item: tea, quantity: 1 },
      ],
    ],
  ])(
    '[T05][F03] %s, on the bill before the link: each item, the total, and nothing twice',
    async (_title, opening) => {
      const listening = await justLinked(opening);
      await expectBillKnown(listening);
    },
  );

  it('[T05][F03] an empty bill is said to be empty, and no item or amount is', async () => {
    const { ear } = await justLinked('empty');
    await ear.quiet();
    const said = ear.since(0);
    expect(said).toContain(NOTHING_SCANNED);
    expect(said.filter((line) => factsOf(line).items.size > 0)).toEqual([]);
  });

  it('[T05][F03] items scanned slowly: each in a line of its own with its size and price, the total when scanning pauses', async () => {
    const listening = await justLinked('empty');
    const { cashier, ear } = listening;
    await ear.quiet(5_000);
    for (const [item, like] of [
      [coffee, /^Instant coffee, two hundred grams, two hundred forty rupees\.$/],
      [bread, /^Bread, four hundred grams, one hundred rupees\.$/],
      [rice, /^Rice, five kilos, four hundred rupees\.$/],
      [tea, /^Tea, two hundred fifty grams, one hundred sixty rupees\.$/],
      [filterCoffee, /^Filter coffee, two hundred grams, two hundred sixty rupees\.$/],
    ] as const) {
      const from = ear.count;
      await scanAll(listening, item);
      await ear.quiet(5_000);
      const said = ear.since(from);
      expect(said[0], 'the item first').toMatch(like);
      expect(factsOf(said[1] ?? '').totals, 'then the total').toEqual([cashier.bill().totalPaise]);
    }
    await expectBillKnown(listening);
    expect(ear.since(0).filter((line) => line === HOW_TO_CHANGE)).toHaveLength(1);
  });

  it('[T05][F03] an item scanned twice is told as two of it, with the quantity and the line price, and as no mistake', async () => {
    const listening = await justLinked('empty');
    const { ear } = listening;
    await ear.quiet(5_000);
    await scanAll(listening, coffee);
    await ear.quiet(5_000);
    const from = ear.count;
    await scanAll(listening, coffee);
    await ear.quiet(5_000);
    expect(tellingsOf(ear.since(from), coffee)).toHaveLength(1);
    expect(factsOf(ear.since(from)[0] ?? '').items.get('Instant coffee')).toEqual({
      quantity: 2,
      pricePaise: 48_000,
      discountPaise: 0,
    });
    await expectBillKnown(listening);
  });

  it('[T05][F03] a scan every second, faster than they can be said: nothing is left out, and nothing comes twice', async () => {
    const listening = await justLinked('empty');
    const { ear } = listening;
    await ear.until(NOTHING_SCANNED);
    for (const item of [coffee, rice, coffee, bread, tea, filterCoffee, bread, coffee]) {
      await scanAll(listening, item);
      await ear.pass(1_000);
    }
    await expectBillKnown(listening);
    expect(
      ear.since(0).filter(isReading).length,
      'put together, not one line for each scan',
    ).toBeLessThan(8 + 3);
  });

  it('[T05][F03] scans in one go while the opening is read: nothing is left out', async () => {
    const listening = await justLinked('sample');
    const { ear } = listening;
    await ear.until(/^Instant coffee/);
    await scanAll(listening, bread, filterCoffee, bread, tea);
    await expectBillKnown(listening);
  });

  it('[T05][F03] a count changed up and down, a line taken off, a discount put on and taken off with its line, each told once', async () => {
    const listening = await justLinked('sample');
    const { cashier, ear } = listening;
    await ear.quiet(5_000);
    const steps: readonly (readonly [() => Promise<unknown>, string, object])[] = [
      [
        () => cashier.setQuantity(coffee, 5),
        'Instant coffee',
        { quantity: 5, pricePaise: 120_000, discountPaise: 0 },
      ],
      [
        () => cashier.setQuantity(coffee, 1),
        'Instant coffee',
        { quantity: 1, pricePaise: 24_000, discountPaise: 0 },
      ],
      [
        () => cashier.setQuantity(bread, 0),
        'Bread',
        { quantity: 0, pricePaise: null, discountPaise: null },
      ],
      [
        () => cashier.applyRiceOffer(),
        'Rice',
        { quantity: 1, pricePaise: 36_000, discountPaise: 4_000 },
      ],
      [
        () => cashier.setQuantity(rice, 0),
        'Rice',
        { quantity: 0, pricePaise: null, discountPaise: null },
      ],
      [() => cashier.scan(rice), 'Rice', { quantity: 1, pricePaise: 40_000, discountPaise: 0 }],
    ];
    for (const [change, name, facts] of steps) {
      const from = ear.count;
      expect(await ear.during(change())).toEqual(APPLIED);
      await ear.quiet(5_000);
      const told = ear.since(from).filter((line) => factsOf(line).items.has(name));
      expect(told, 'one line for one change').toHaveLength(1);
      expect(factsOf(told[0] ?? '').items.get(name), told[0]).toEqual(facts);
      const said = ear.since(from);
      expect(factsOf(said[1] ?? '').totals, said.join('\n')).toEqual([cashier.bill().totalPaise]);
    }
    await expectBillKnown(listening);
  });

  it('[T05][F03] an offer of the store that is not on the bill is told once, as an offer, and as a discount once it is applied', async () => {
    const listening = await justLinked([{ item: rice, quantity: 1 }]);
    const { cashier, ear } = listening;
    await ear.quiet();
    const offers = () => ear.since(0).filter((line) => factsOf(line).offers.has('Rice'));
    expect(offers()).toHaveLength(1);
    expect(factsOf(offers()[0] ?? '').offers.get('Rice')).toBe(4_000);
    expect(offers()[0]).toMatch(/not on your bill yet/);
    await scanAll(listening, bread, tea);
    await ear.quiet();
    await scanAll(listening, bread);
    await ear.quiet();
    expect(offers(), 'not with each total').toHaveLength(1);
    expect(await ear.during(cashier.applyRiceOffer())).toEqual(APPLIED);
    await expectBillKnown(listening);
    expect(offers()).toHaveLength(1);
  });

  it('[T05][F03] an offer that the cashier applies before it was told is told as a discount alone', async () => {
    const listening = await justLinked('empty');
    const { cashier, ear } = listening;
    await ear.quiet(5_000);
    await scanAll(listening, rice);
    expect(await ear.during(cashier.applyRiceOffer())).toEqual(APPLIED);
    await expectBillKnown(listening);
    expect(ear.since(0).filter((line) => factsOf(line).offers.size > 0)).toEqual([]);
  });

  it('[T05][F03] the total is said when scanning has paused, not between two scans, and not again while it is the same', async () => {
    const listening = await justLinked('empty');
    const { ear } = listening;
    await ear.quiet(5_000);
    for (const item of [bread, tea, coffee]) {
      const from = ear.count;
      await scanAll(listening, item);
      await ear.heardOut(await ear.until(new RegExp(`^${item.name}`), 10_000, from));
      await ear.pass(1_000);
    }
    const totals = () => ear.since(0).filter((line) => factsOf(line).totals.length > 0);
    expect(totals(), 'no total while the scans follow each other').toEqual([]);
    await ear.quiet();
    expect(totals()).toHaveLength(1);
    await ear.pass(60_000);
    expect(totals()).toHaveLength(1);
    await expectBillKnown(listening);
  });
});
