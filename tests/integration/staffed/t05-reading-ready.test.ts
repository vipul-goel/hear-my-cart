import { describe, expect, it } from 'vitest';

import { APPLIED, NUMBER_A, NUMBER_B, NUMBER_C } from './helpers/index.js';
import {
  BLAMING,
  ITEMS,
  Ear,
  audit,
  factsOf,
  isReading,
  justLinked,
  numberIn,
  readOut,
  scanAll,
  tellingsOf,
  timeline,
  type Listening,
} from './reading-support.js';

/*
 * The basket is marked ready while the bill is read aloud (docs/FEATURES.md, F03; docs/TEST_PLAN.md,
 * T05): how many items there are, what was taken off, the total, and the offer to read every item. A
 * shopper who answers it with yes, with no or not at all knows what there is to know. And two lanes
 * with a shopper each: each hears only their own bill.
 */

const { coffee, filterCoffee, rice, bread, tea } = ITEMS;

const OFFER = /Shall I read every item\?$/;

/** What the line at Ready says: how many different items, how many units, and the total. */
function countsIn(line: string): { items: number; units: number; totals: readonly number[] } {
  const [, items = '', units = ''] =
    /\b([a-z ]+) different items are on your bill, ([a-z ]+) units in all\./i.exec(line) ?? [];
  return { items: numberIn(items), units: numberIn(units), totals: factsOf(line).totals };
}

/** The basket is marked ready, and the offer that comes with it is heard to its end. */
async function offered({ ear, cashier }: Listening): Promise<{ line: string; from: number }> {
  expect(await ear.during(cashier.ready())).toEqual(APPLIED);
  const line = await ear.until(OFFER);
  await ear.heardOut(line);
  return { line: line.text, from: ear.said.indexOf(line) + 1 };
}

/** Several items are still to be read: one plays, and bread and filter coffee wait behind it. */
async function withSomeLeft(): Promise<Listening> {
  const listening = await readOut('sample');
  await scanAll(listening, tea);
  await listening.ear.until(/^Tea/);
  await scanAll(listening, bread, filterCoffee);
  return listening;
}

describe('[T05][F03] the words when the basket is marked ready', () => {
  it('[T05][F03] how many items, the total and the offer, from the bill as it stands', async () => {
    const listening = await readOut('sample');
    await scanAll(listening, tea, filterCoffee);
    await listening.ear.quiet();
    const { line } = await offered(listening);
    const bill = listening.cashier.bill();
    expect(countsIn(line)).toEqual({
      items: bill.lines.length,
      units: bill.lines.reduce((sum, { quantity }) => sum + quantity, 0),
      totals: [bill.totalPaise],
    });
    expect(line).not.toContain('taken off');
    expect(line).not.toMatch(BLAMING);
  });

  it('[T05][F03] what was taken off the bill is named', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await ear.during(cashier.setQuantity(bread, 0));
    await ear.during(cashier.setQuantity(tea, 0));
    await ear.quiet();
    const { line } = await offered(listening);
    expect(line).toMatch(/taken off your bill/);
    expect(line).toMatch(/\bbread\b/i);
    expect(line).toMatch(/\btea\b/i);
    expect(line).not.toMatch(/coffee|rice/i);
    expect(countsIn(line)).toMatchObject({ items: 2, units: 3, totals: [88_000] });
  });

  it('[T05][F03] an item that went off and came back is not called taken off', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await ear.during(cashier.setQuantity(bread, 0));
    await scanAll(listening, bread);
    await ear.quiet();
    const { line } = await offered(listening);
    expect(line).not.toMatch(/taken off|bread/i);
  });
});

describe('[T05][F03] the answer to the offer', () => {
  it('[T05][F03] yes: every item of the bill is read, with its count and price', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await ear.during(cashier.applyRiceOffer());
    await ear.quiet();
    const { from } = await offered(listening);
    await ear.answer('Yes.');
    await ear.quiet();
    const told = factsOf(ear.since(from).join(' ')).items;
    expect(Object.fromEntries(told), timeline(ear)).toEqual({
      'Instant coffee': { quantity: 2, pricePaise: 48_000, discountPaise: 0 },
      Rice: { quantity: 1, pricePaise: 36_000, discountPaise: 4_000 },
      Bread: { quantity: 1, pricePaise: 10_000, discountPaise: 0 },
      Tea: { quantity: 1, pricePaise: 16_000, discountPaise: 0 },
    });
  });

  it('[T05][F03] yes while items were still to be read: they are in the list, and are not read after it', async () => {
    const listening = await withSomeLeft();
    const { ear, cashier } = listening;
    const { from } = await offered(listening);
    await ear.answer('Yes.');
    await ear.quiet();
    for (const item of [coffee, rice, bread, tea, filterCoffee]) {
      expect(tellingsOf(ear.since(from), item), timeline(ear)).toHaveLength(1);
    }
    audit(ear, cashier.bill(), { mayRepeat: () => true });
  });

  it('[T05][F03] no: "All right." and nothing more', async () => {
    const listening = await withSomeLeft();
    const { ear } = listening;
    const { from } = await offered(listening);
    await ear.answer('No.');
    await ear.pass(40_000);
    expect(ear.since(from), timeline(ear)).toEqual(['All right.']);
  });

  it('[T05][F03] silence, with nothing left to read: nothing more is said', async () => {
    const listening = await readOut('sample');
    const { ear } = listening;
    const { from } = await offered(listening);
    await ear.pass(40_000);
    expect(ear.since(from), timeline(ear)).toEqual([]);
  });

  it('[T05][F03] silence, with items left to read: nothing of them while the question stands, and then each once', async () => {
    const listening = await withSomeLeft();
    const { ear, cashier, world } = listening;
    const { from } = await offered(listening);
    const asked = world.now();
    await ear.quiet();
    expect((ear.said[from]?.at ?? 0) - asked, timeline(ear)).toBeGreaterThanOrEqual(5_000);
    audit(ear, cashier.bill());
    for (const item of [bread, filterCoffee]) {
      expect(tellingsOf(ear.since(from), item), timeline(ear)).toHaveLength(1);
    }
  });

  it.each(['Only totals.', 'Stop reading.'])(
    '[T05][F03] the offer is made after "%s" too, and its yes reads everything that was not read',
    async (words) => {
      const listening = await readOut('sample');
      const { ear } = listening;
      await ear.answer(words);
      await scanAll(listening, tea, filterCoffee);
      await ear.quiet();
      const { line, from } = await offered(listening);
      expect(line).not.toMatch(/tea|filter/i);
      await ear.answer('Yes.');
      await ear.quiet();
      const { items } = factsOf(ear.since(from).join(' '));
      expect(items.get('Tea')).toMatchObject({ quantity: 2, pricePaise: 32_000 });
      expect(items.get('Filter coffee')).toMatchObject({ quantity: 1, pricePaise: 26_000 });
      expect(items.size).toBe(5);
    },
  );
});

describe('[T05][F03] the bill changes after it was marked ready', () => {
  it('[T05][F03] once the offer was heard: that the review does not stand, the item with its price, and the total', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await offered(listening);
    await ear.pass(1_000);
    const from = ear.count;
    await scanAll(listening, tea);
    await ear.quiet();
    const said = ear.since(from);
    expect(said[0]).toMatch(/^Your basket changed after it was marked ready/);
    expect(factsOf(said.join(' ')).totals.at(-1)).toBe(cashier.bill().totalPaise);
    expect(tellingsOf(said, tea), timeline(ear)).toHaveLength(1);
    audit(ear, cashier.bill(), { mayRepeat: ({ text }) => !isReading(text) });
  });

  /* Here the price of the line is part of it: the quantity alone is not what the screen shows. */
  it('[T05][F03] while the line of Ready is being said: a shopper who says nothing hears what two of the item cost', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await ear.during(cashier.ready());
    await ear.pass(3_000);
    await scanAll(listening, tea);
    await ear.quiet();
    audit(ear, cashier.bill(), { mayRepeat: ({ text }) => !isReading(text) });
  });

  it('[T05][F03] a removal after a no: told, and the offer comes again with the next Ready', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await offered(listening);
    await ear.answer('No.');
    await ear.quiet();
    const from = ear.count;
    await ear.during(cashier.setQuantity(bread, 0));
    await ear.quiet();
    expect(tellingsOf(ear.since(from), bread), timeline(ear)).toHaveLength(1);
    const { line } = await offered(listening);
    expect(line).toMatch(/taken off your bill, bread/);
    expect(countsIn(line).totals).toEqual([cashier.bill().totalPaise]);
  });
});

describe('[T02][T05][F03] several lanes at once', () => {
  it('[T02][T05][F03] three shoppers with different bills: each hears their own, whole and once', async () => {
    const first = await justLinked('empty', { number: NUMBER_A });
    const second = await justLinked('sample', { in: first.world, number: NUMBER_B });
    const third = await justLinked([{ item: tea, quantity: 2 }], {
      in: first.world,
      number: NUMBER_C,
    });
    const all = [first, second, third];
    Ear.together(...all.map(({ ear }) => ear));
    await scanAll(first, rice, rice);
    await scanAll(second, filterCoffee);
    await first.ear.pass(3_000);
    await scanAll(third, bread);
    await second.ear.during(second.cashier.setQuantity(coffee, 1));
    await scanAll(first, coffee);
    for (const { ear } of all) await ear.quiet();
    // The opening lines of the first two were partly played while the others were linked.
    for (const { ear, cashier } of all) audit(ear, cashier.bill());
    for (const item of [bread, tea, filterCoffee]) {
      expect(tellingsOf(first.ear.since(0), item)).toEqual([]);
    }
    for (const item of [coffee, rice, filterCoffee]) {
      expect(tellingsOf(third.ear.since(0), item)).toEqual([]);
    }
  });
});
