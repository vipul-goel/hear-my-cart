import { describe, expect, it } from 'vitest';

import { ON_SCREEN, SENDING, aboutItem, ONE_COFFEE } from './helpers/index.js';
import {
  ITEMS,
  audit,
  factsOf,
  isReading,
  readOut,
  scanAll,
  timeline,
  type Listening,
} from './reading-support.js';
import { QUESTIONS } from './t06-spoken-support.js';

/*
 * A value that the shopper asked for and that changes soon after it was said (docs/TEST_PLAN.md, T05;
 * docs/FEATURES.md, F03 and 6.6). The new value is told once, by a correction or by the reading. And a
 * question that waits for its yes is not disturbed by it: nothing is said between the two.
 */

const { coffee, rice, tea } = ITEMS;

const HOW_MANY = 'How many teas are there?';
const LINE_PRICE = 'What does the tea cost?';

/** What the shopper does just before asking for a change of the bill. */
const BEFORE: Readonly<Record<string, (listening: Listening) => Promise<void>>> = {
  'the total was heard to its end': async ({ ear }) => {
    await ear.press('3');
    await ear.heardOut();
  },
  'the total was being said': async ({ ear }) => {
    await ear.press('3');
    await ear.pass(2_000);
  },
};

describe('[T05][T06][F03] a value that was just said changes while a question waits for its yes', () => {
  it.each(
    ['Read every item.', 'Only totals.', 'Stop reading.'].flatMap((setting) =>
      Object.keys(BEFORE).map((said) => ({ setting, said })),
    ),
  )(
    '[T05][T06][F03] after "$setting", and $said: nothing is said between the question and its yes, and the yes counts',
    async ({ setting, said }) => {
      const listening = await readOut('sample');
      const { ear, world } = listening;
      if (setting !== 'Read every item.') await ear.answer(setting);
      await ear.quiet(6_000);
      await BEFORE[said]?.(listening);
      world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
      const from = ear.count;
      await ear.say(ONE_COFFEE.words);
      const question = await ear.until(QUESTIONS.draft, 6_000, from);
      await ear.pass(2_000);
      await scanAll(listening, rice);
      await ear.heardOut(question);
      await ear.pass(3_500);
      const asked = ear.said.indexOf(question);
      expect(ear.since(asked), timeline(ear)).toEqual([QUESTIONS.draft]);
      expect(await ear.say('Yes.')).toEqual([SENDING, ON_SCREEN]);
    },
  );
});

describe('[T05][F03] a value that was just said changes', () => {
  it.each([
    { words: HOW_MANY, field: 'quantity' },
    { words: LINE_PRICE, field: 'linePrice' },
  ] as const)(
    '[T05][F03] "$words", and a scan under the answer: the new value is told once, and no old one after it',
    async ({ words, field }) => {
      const listening = await readOut('sample');
      const { ear, world, cashier } = listening;
      world.model.whenAsked(
        words,
        aboutItem('tea', (ref) => ({ kind: 'query', field, ref })),
      );
      const from = ear.count;
      await ear.say(words);
      await ear.pass(500);
      await scanAll(listening, tea);
      await ear.quiet();
      const told = ear
        .since(from + 1)
        .filter((line) => factsOf(line).items.get('Tea')?.quantity === 2);
      expect(told, timeline(ear)).toHaveLength(1);
      expect(factsOf(ear.since(from).join(' ')).totals).toEqual([cashier.bill().totalPaise]);
    },
  );

  it('[T05][F03] an answer that was heard to its end, and a scan: the reading tells it with the price, once', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    world.model.whenAsked(
      HOW_MANY,
      aboutItem('tea', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );
    await ear.say(HOW_MANY);
    await ear.heardOut();
    await ear.pass(1_000);
    await scanAll(listening, tea, coffee);
    await ear.quiet();
    audit(ear, cashier.bill(), { mayRepeat: ({ text }) => !isReading(text) });
  });
});
