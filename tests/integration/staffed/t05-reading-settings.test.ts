import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  HOW_TO_CHANGE,
  ONE_COFFEE,
  SPEECH_PAUSED,
  SPEECH_RESUMED,
  aboutItem,
  plainAnswer,
} from './helpers/index.js';
import {
  ITEMS,
  audit,
  expectNoBillInLog,
  factsOf,
  isReading,
  justLinked,
  onlyReading,
  readOut,
  scanAll,
  tellingsOf,
  timeline,
  type Listening,
} from './reading-support.js';
import { QUESTIONS } from './t06-spoken-support.js';

/*
 * How much of the bill is read is up to the shopper, by voice and at any time: every item, only
 * totals, or nothing (docs/TEST_PLAN.md, T05; docs/FEATURES.md, F03). What is turned off is not told,
 * and nothing of it is lost: the way back, "what did I miss" and the offer at Ready each tell it.
 */

const { coffee, filterCoffee, rice, bread, tea } = ITEMS;

/* The answers that set how much is read, word for word. */
const READING_ITEMS = 'From now on I will read every item as it is scanned.';
const READING_TOTALS =
  'From now on I will read only the total, when it changes. To hear every item again, say read every item.';
const READING_NOTHING =
  'From now on I will read the bill only when you ask. To hear every item again, say read every item.';
const NOTHING_NEW = 'Nothing is new on your bill.';
const WHAT_DID_I_MISS = 'What did I miss?';

const totalsOf = (lines: readonly string[]): number[] =>
  lines.flatMap((line) => [...factsOf(line).totals]);

/** The shopper says this, and everything that follows by itself is heard. Gives all of it. */
async function sayAndListen({ ear }: Listening, words: string): Promise<string[]> {
  const from = ear.count;
  await ear.answer(words);
  await ear.quiet();
  return ear.since(from);
}

/** So many changes of every kind, with a pause after them. Gives what was said of it. */
async function changeMuch(listening: Listening): Promise<string[]> {
  const { ear, cashier } = listening;
  const from = ear.count;
  await scanAll(listening, tea, filterCoffee);
  await ear.during(cashier.setQuantity(bread, 0));
  await ear.during(cashier.applyRiceOffer());
  await ear.quiet();
  return ear.since(from);
}

/** What the shopper hears of it in the end: the four changes, and the total as it is now. */
function expectMuchTold({ cashier, ear }: Listening, lines: readonly string[]): void {
  const facts = factsOf(lines.join(' '));
  expect(Object.fromEntries(facts.items), timeline(ear)).toEqual({
    Tea: { quantity: 2, pricePaise: 32_000, discountPaise: 0 },
    'Filter coffee': { quantity: 1, pricePaise: 26_000, discountPaise: 0 },
    Bread: { quantity: 0, pricePaise: null, discountPaise: null },
    Rice: { quantity: 1, pricePaise: 36_000, discountPaise: 4_000 },
  });
  for (const item of [tea, filterCoffee, bread, rice]) {
    expect(tellingsOf(lines, item), timeline(ear)).toHaveLength(1);
  }
  expect(tellingsOf(lines, coffee), 'the coffee was told long ago').toEqual([]);
  expect(totalsOf(ear.since(0)).at(-1)).toBe(cashier.bill().totalPaise);
}

describe('[T05][F03] only totals', () => {
  it.each(['Only totals.', 'Just the total.', 'From now on, only totals.'])(
    '[T05][F03] after "%s" no item is told, and the total once after each pause in which it changed',
    async (words) => {
      const listening = await readOut('sample');
      const { ear, cashier } = listening;
      expect(await sayAndListen(listening, words)).toEqual([READING_TOTALS]);
      const said = await changeMuch(listening);
      expect(
        said.filter((line) => factsOf(line).items.size > 0),
        timeline(ear),
      ).toEqual([]);
      expect(totalsOf(said)).toEqual([cashier.bill().totalPaise]);
      const from = ear.count;
      await scanAll(listening, coffee);
      await ear.during(cashier.setQuantity(coffee, 2));
      await ear.quiet();
      expect(ear.since(from), 'the same total is no change').toEqual([]);
    },
  );

  it('[T05][F03] and back to every item: what changed meanwhile in one go, and then each item as it is scanned', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await sayAndListen(listening, 'Only totals.');
    await changeMuch(listening);
    const said = await sayAndListen(listening, 'Read every item.');
    expect(said[0]).toBe(READING_ITEMS);
    expectMuchTold(listening, said);
    await scanAll(listening, coffee);
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });
});

describe('[T05][F03] nothing', () => {
  it.each(['Stop reading.', 'Be quiet.'])(
    '[T05][F03] after "%s" nothing of any change is said, however long it takes',
    async (words) => {
      const listening = await readOut('sample');
      expect(await sayAndListen(listening, words)).toEqual([READING_NOTHING]);
      expect(await changeMuch(listening)).toEqual([]);
      const { ear } = listening;
      const from = ear.count;
      await ear.pass(60_000);
      expect(ear.since(from)).toEqual([]);
    },
  );

  it('[T05][F03] said over an item: the item ends, and nothing of it or after it is read', async () => {
    const listening = await justLinked('sample');
    const { ear, cashier } = listening;
    await ear.until(/^Instant coffee/);
    await ear.pass(4_000);
    const from = ear.count;
    await ear.say('Stop reading.');
    await scanAll(listening, bread);
    await ear.quiet();
    expect(ear.since(from), timeline(ear)).toEqual([READING_NOTHING]);
    const back = await sayAndListen(listening, 'Read every item.');
    expect(back[0]).toBe(READING_ITEMS);
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it.each(['Read every item.', 'Read the items.', 'Start reading.', 'Keep reading.'])(
    '[T05][F03] back with "%s": what changed meanwhile once, and then each item as it is scanned',
    async (words) => {
      const listening = await readOut('sample');
      const { ear, cashier } = listening;
      await sayAndListen(listening, 'Stop reading.');
      await changeMuch(listening);
      const said = await sayAndListen(listening, words);
      expect(said[0]).toBe(READING_ITEMS);
      expectMuchTold(listening, said);
      const from = ear.count;
      await scanAll(listening, coffee);
      await ear.quiet();
      expect(tellingsOf(ear.since(from), coffee)).toHaveLength(1);
      audit(ear, cashier.bill(), { accountOf: onlyReading() });
    },
  );

  it('[T05][F03] to nothing, to totals, to nothing and to every item: each tells what it says, and no change is lost or told twice', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await sayAndListen(listening, 'Stop reading.');
    await scanAll(listening, tea);
    await ear.quiet();
    const totals = await sayAndListen(listening, 'Only totals.');
    expect(totals[0]).toBe(READING_TOTALS);
    expect(totals.filter((line) => factsOf(line).items.size > 0)).toEqual([]);
    await scanAll(listening, bread);
    await ear.quiet();
    expect(totalsOf(ear.since(0)).at(-1)).toBe(cashier.bill().totalPaise);
    await sayAndListen(listening, 'Stop reading.');
    await scanAll(listening, bread);
    await ear.quiet();
    await sayAndListen(listening, 'Read every item.');
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
    for (const item of [tea, bread]) {
      expect(
        ear.said.filter(({ text }) => tellingsOf([text], item).length > 0),
        timeline(ear),
      ).toHaveLength(2);
    }
  });

  it('[T05][F06] the outcome of a request is told all the same', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    await sayAndListen(listening, 'Stop reading.');
    world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    await ear.say(ONE_COFFEE.words);
    await ear.heardOut();
    await ear.answer('Yes.');
    await ear.quiet();
    const from = ear.count;
    expect(await ear.during(cashier.approve())).toEqual(APPLIED);
    await ear.quiet();
    expect(ear.since(from)).toEqual([
      'Your bill now shows one packet. Your current total is nine hundred rupees.',
    ]);
  });

  it('[T05][F03] a value that was just said and is wrong now is put right all the same', async () => {
    const listening = await readOut('sample');
    const { ear, world } = listening;
    world.model.whenAsked(
      'How many teas?',
      aboutItem('tea', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );
    await sayAndListen(listening, 'Stop reading.');
    const from = ear.count;
    await ear.say('How many teas?');
    await ear.heardOut();
    await scanAll(listening, tea);
    await ear.quiet();
    expect(ear.since(from), timeline(ear)).toEqual([
      'Tea. One box is on the register.',
      'Tea. Two boxes are on the register.',
    ]);
  });
});

describe('[T05][F03] what did I miss', () => {
  it('[T05][F03] with nothing missed it says so and the total, and no item', async () => {
    const listening = await readOut('sample');
    const said = await sayAndListen(listening, WHAT_DID_I_MISS);
    expect(said[0]).toContain(NOTHING_NEW);
    expect(factsOf(said.join(' ')).items.size, said.join('\n')).toBe(0);
  });

  it.each(['Only totals.', 'Stop reading.'])(
    '[T05][F03] after "%s" it tells every change, once, and nothing that was heard; asked again, nothing',
    async (words) => {
      const listening = await readOut('sample');
      const { ear } = listening;
      await sayAndListen(listening, words);
      await changeMuch(listening);
      const said = await sayAndListen(listening, WHAT_DID_I_MISS);
      expectMuchTold(listening, said);
      const again = await sayAndListen(listening, WHAT_DID_I_MISS);
      expect(again.join(' '), timeline(ear)).toContain(NOTHING_NEW);
      expect(factsOf(again.join(' ')).items.size).toBe(0);
      const from = ear.count;
      await scanAll(listening, coffee);
      await ear.quiet();
      expect(
        ear.since(from).filter((line) => factsOf(line).items.size > 0),
        'it sets nothing',
      ).toEqual([]);
    },
  );

  it('[T05][F03] asked over an item: that item and the ones behind it, each once', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await scanAll(listening, tea);
    await ear.until(/^Tea/);
    await scanAll(listening, bread, filterCoffee);
    await ear.pass(500);
    const from = ear.count;
    await ear.say(WHAT_DID_I_MISS);
    await ear.quiet();
    for (const item of [tea, bread, filterCoffee]) {
      expect(tellingsOf(ear.since(from), item), timeline(ear)).toHaveLength(1);
    }
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });
});

describe('[T05][F03] "stop" over an item', () => {
  /** "Stop." over the tea, with bread and filter coffee still to come. */
  async function stopped(words = 'Stop.'): Promise<Listening & { readonly from: number }> {
    const listening = await readOut('sample');
    const { ear } = listening;
    await scanAll(listening, tea);
    await ear.until(/^Tea/);
    await scanAll(listening, bread, filterCoffee);
    await ear.pass(500);
    const from = ear.count;
    expect(await ear.say(words), 'answered with silence').toEqual([]);
    return { ...listening, from };
  }

  it('[T05][F03] ends the line, and only the total follows; what is scanned later is read', async () => {
    const { ear, cashier, from } = await stopped();
    await ear.quiet();
    expect(
      ear.since(from).filter((line) => factsOf(line).items.size > 0),
      timeline(ear),
    ).toEqual([]);
    expect(totalsOf(ear.since(from))).toEqual([cashier.bill().totalPaise]);
    const later = ear.count;
    await scanAll({ ear, cashier }, rice);
    await ear.quiet();
    const told = ear.since(later).filter((line) => factsOf(line).items.size > 0);
    expect(told, timeline(ear)).toHaveLength(1);
    expect([...factsOf(told[0] ?? '').items.keys()]).toEqual(['Rice']);
    expect(totalsOf(ear.since(later))).toEqual([cashier.bill().totalPaise]);
  });

  it('[T05][F03] and then "what did I miss" tells every item that was not heard, and no other', async () => {
    const listening = await stopped();
    const { ear, cashier } = listening;
    await ear.quiet();
    await scanAll(listening, rice);
    await ear.quiet();
    const said = await sayAndListen(listening, WHAT_DID_I_MISS);
    const { items } = factsOf(said.join(' '));
    expect([...items.keys()].sort(), timeline(ear)).toEqual(['Bread', 'Filter coffee', 'Tea']);
    audit(ear, cashier.bill(), {
      accountOf: onlyReading(),
      mayRepeat: ({ text }) => totalsOf([text]).length > 0,
    });
  });

  it('[T05][F03] and then yes to the offer at Ready tells every item, those that were not heard among them', async () => {
    const listening = await stopped();
    const { ear, cashier } = listening;
    await ear.quiet();
    expect(await ear.during(cashier.ready())).toEqual(APPLIED);
    await ear.heardOut(await ear.until(/Shall I read every item\?$/));
    const from = ear.count;
    await ear.answer('Yes.');
    await ear.quiet();
    const { items } = factsOf(ear.since(from).join(' '));
    expect([...items.keys()].sort(), timeline(ear)).toEqual(
      ['Bread', 'Filter coffee', 'Instant coffee', 'Rice', 'Tea'].sort(),
    );
    audit(ear, cashier.bill(), { accountOf: onlyReading(), mayRepeat: () => true });
  });
});

describe('[T05][F03] the same words at the default setting', () => {
  it.each(['Read the items.', 'Read every item.'])(
    '[T05][F03] "%s" while every item is read already: the whole bill is read, and nothing else changes',
    async (words) => {
      const listening = await readOut('sample');
      const { ear, cashier } = listening;
      const said = await sayAndListen(listening, words);
      const { items } = factsOf(said.join(' '));
      expect([...items.keys()].sort(), timeline(ear)).toEqual([
        'Bread',
        'Instant coffee',
        'Rice',
        'Tea',
      ]);
      await scanAll(listening, tea);
      await ear.quiet();
      audit(ear, cashier.bill(), {
        accountOf: onlyReading(),
        mayRepeat: ({ text }) => said.includes(text),
      });
    },
  );

  it('[T05][F03] "repeat" and 7 after an item say it again from the bill as it is then', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await sayAndListen(listening, 'Stop reading.');
    await sayAndListen(listening, 'Read every item.');
    await scanAll(listening, tea);
    await ear.heardOut(await ear.until(/^Tea/));
    const from = ear.count;
    await ear.press('7');
    await ear.quiet(6_000);
    const [again = ''] = ear.since(from);
    expect(factsOf(again).items.get('Tea'), timeline(ear)).toEqual({
      quantity: 2,
      pricePaise: 32_000,
      discountPaise: 0,
    });
    audit(ear, cashier.bill(), {
      accountOf: onlyReading(),
      mayRepeat: ({ text }) => text === again,
    });
  });
});

describe('[T05][F03] how to hear less is said once', () => {
  it('[T05][F03] after the first total, and never again in the call', async () => {
    const listening = await justLinked('empty');
    const { ear } = listening;
    await ear.quiet();
    for (const item of [bread, tea, coffee]) {
      await scanAll(listening, item);
      await ear.quiet();
    }
    const said = ear.since(0);
    expect(said.filter((line) => line === HOW_TO_CHANGE)).toHaveLength(1);
    const first = said.findIndex((line) => totalsOf([line]).length > 0);
    expect(said.indexOf(HOW_TO_CHANGE), timeline(ear)).toBe(first + 1);
  });

  it('[T05][T06][F03] not between a question and its yes: it waits until the request was sent', async () => {
    const listening = await justLinked('sample');
    const { ear, world, cashier } = listening;
    world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    const total = await ear.until(/^Your current total/);
    await ear.pass(total.endsAt - world.now() - 200);
    const from = ear.count;
    await ear.say(ONE_COFFEE.words);
    await ear.heardOut();
    await ear.pass(3_000);
    expect(ear.since(from), timeline(ear)).toEqual([QUESTIONS.draft]);
    await ear.answer('Yes.', {}, 500);
    await ear.quiet();
    expect(cashier.cards()).toHaveLength(1);
    expect(ear.since(0).filter((line) => line === HOW_TO_CHANGE)).toHaveLength(1);
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });
});

describe('[T05][F03] the call does not listen for a while', () => {
  it.each(['key', 'words'] as const)(
    '[T05][F03] listening is paused by %s: the reading goes on, and only the words of the shopper are not taken',
    async (how) => {
      const listening = await readOut('sample');
      const { ear, cashier } = listening;
      if (how === 'key') await ear.press('*');
      else await ear.answer('Stop listening.');
      await ear.quiet(6_000);
      expect(ear.since(0)).toContain(SPEECH_PAUSED);
      await changeMuch(listening);
      audit(ear, cashier.bill(), { accountOf: onlyReading() });
      const from = ear.count;
      await ear.say('Stop reading.');
      await scanAll(listening, coffee);
      await ear.quiet();
      expect(tellingsOf(ear.since(from), coffee), timeline(ear)).toHaveLength(1);
      expect(ear.since(0)).not.toContain(READING_NOTHING);
      await ear.press('*');
      await ear.quiet();
      expect(ear.since(0)).toContain(SPEECH_RESUMED);
      audit(ear, cashier.bill(), { accountOf: onlyReading() });
    },
  );
});

describe('[T05][T15][F03] what the log holds of it', () => {
  it('[T05][T15][F03] that something was read and how much is read, and no item, amount, count or name', async () => {
    const listening = await readOut('sample');
    const { ear, cashier, world } = listening;
    await changeMuch(listening);
    for (const words of ['Only totals.', 'Stop reading.', WHAT_DID_I_MISS, 'Read every item.']) {
      await sayAndListen(listening, words);
      await scanAll(listening, bread);
      await ear.quiet();
    }
    await ear.during(cashier.ready());
    await ear.quiet();
    const logged = world.capture.textWithoutLoggerNumbers();
    expect(logged, 'the log tells that the bill was read').toContain('billRead');
    expect(logged).toContain('readingLevel');
    expectNoBillInLog(ear);
  });
});

describe('[T05][F03] following an item and the alerts, for a shopper who hears less', () => {
  const FOLLOW = 'Tell me when the instant coffee changes.';
  const ALERTS_ON = 'Tell me about repeats and discounts.';

  it.each(['Only totals.', 'Stop reading.'])(
    '[T05][F03] after "%s": the followed item is told once for each change, another item is not',
    async (words) => {
      const listening = await readOut('sample');
      const { ear, world, cashier } = listening;
      world.model.whenAsked(
        FOLLOW,
        aboutItem('instant coffee', (ref) => ({ kind: 'watch', ref })),
      );
      await sayAndListen(listening, words);
      await sayAndListen(listening, FOLLOW);
      for (const quantity of [3, 1]) {
        const from = ear.count;
        await ear.during(cashier.setQuantity(coffee, quantity));
        await ear.quiet();
        const told = ear.since(from).filter((line) => /coffee/i.test(line));
        expect(told, timeline(ear)).toHaveLength(1);
      }
      const from = ear.count;
      await scanAll(listening, tea, bread);
      await ear.quiet();
      expect(ear.since(from).filter((line) => /tea|bread/i.test(line))).toEqual([]);
    },
  );

  it('[T05][F03] with nothing read: a repeat and a discount are each told once by their alert, a plain scan is not', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    world.model.whenAsked(
      ALERTS_ON,
      plainAnswer({ kind: 'alerts', repeats: true, discounts: true }),
    );
    await sayAndListen(listening, 'Stop reading.');
    await sayAndListen(listening, ALERTS_ON);
    for (const [change, tells] of [
      [() => cashier.scan(tea), /\btea\b/i],
      [() => cashier.applyRiceOffer(), /\brice\b/i],
    ] as const) {
      const from = ear.count;
      await ear.during(change());
      await ear.quiet();
      expect(ear.since(from), timeline(ear)).toHaveLength(1);
      expect(ear.since(from)[0]).toMatch(tells);
    }
    const from = ear.count;
    await scanAll(listening, filterCoffee);
    await ear.during(cashier.setQuantity(bread, 0));
    await ear.quiet();
    expect(ear.since(from)).toEqual([]);
  });

  it('[T05][F03] told by an alert and then back to every item: that change is not told again', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    world.model.whenAsked(
      FOLLOW,
      aboutItem('instant coffee', (ref) => ({ kind: 'watch', ref })),
    );
    await sayAndListen(listening, 'Stop reading.');
    await sayAndListen(listening, FOLLOW);
    await scanAll(listening, coffee);
    await scanAll(listening, tea);
    await ear.quiet();
    const said = await sayAndListen(listening, 'Read every item.');
    expect(tellingsOf(said, tea)).toHaveLength(1);
    expect(totalsOf(ear.since(0)).at(-1)).toBe(cashier.bill().totalPaise);
    expect(isReading(said[0] ?? '')).toBe(false);
  });
});
