import { describe, expect, it } from 'vitest';

import {
  NOTHING_DONE,
  expectReading,
  expectSentAlone,
  heardOut,
  readbackOf,
  waits,
} from './call-open-support.js';
import { LEFT, WHICH_COFFEE, callCashier, draftsOf } from './more-requests-open-support.js';
import {
  BILLS,
  amountsIn,
  labelOf,
  proposing,
  reply,
  total,
  type Asked,
  type ItemName,
  type Proposed,
} from './open-support.js';
import { NO_DATA_LINE, callAfter, expectNothingComesOfAYes } from './question-as-topic-support.js';
import { names } from '../queries/spoken.js';

/*
 * The topic "a question about an item" as one of several tasks of a reply, while the caller only asked
 * (docs/FEATURES.md, F02 criterion 15, F04 criteria 11, 16 and 20), and a removal of each of two items
 * that the words do not tell apart (F04 criteria 1 and 3). docs/TEST_PLAN.md, T04.
 */

const topic = (item?: ItemName): Proposed => callCashier('itemQuestion', item);
const remove = (item: ItemName): Proposed => ({ do: 'remove', items: [item] });

/** The line names no item of the bill but these. */
function expectOnlyNamed(line: string, allowed: readonly ItemName[]): void {
  for (const item of ['coffee', 'rice', 'bread', 'tea', 'filter'] as const) {
    if (!allowed.includes(item)) {
      expect(names(line, labelOf(item)), `${item} is named in: ${line}`).toBe(false);
    }
  }
}

describe('[T04] several questions in one sentence, one or more of them taken for a topic', () => {
  interface Sentence {
    readonly words: string;
    readonly asks: readonly Asked[];
    readonly topics: readonly Proposed[];
    readonly says: readonly string[];
    readonly totalSaid?: true;
    readonly about: readonly ItemName[];
  }
  /** The count as one of several answers in a line. Asked alone it is a sentence of its own. */
  const COUNT = 'Instant coffee, two packets.';
  const SENTENCES: readonly Sentence[] = [
    {
      words: 'How many coffees are there, and is the tea strong?',
      asks: [{ ask: 'quantity', items: ['coffee'] }],
      topics: [topic('tea')],
      says: [COUNT, NO_DATA_LINE],
      about: ['coffee', 'tea'],
    },
    {
      words: 'What is my total, and why are there two coffees?',
      asks: [{ ask: 'total' }],
      topics: [topic('coffee')],
      says: [COUNT],
      totalSaid: true,
      about: ['coffee'],
    },
    {
      words: 'Why are there two coffees? Is the tea strong?',
      asks: [],
      topics: [topic('coffee'), topic('tea')],
      says: [COUNT, NO_DATA_LINE],
      about: ['coffee', 'tea'],
    },
    {
      words: 'What is my total? Is the bread soft?',
      asks: [{ ask: 'total' }],
      topics: [topic('bread')],
      says: [NO_DATA_LINE],
      totalSaid: true,
      about: ['bread'],
    },
  ];

  it.each(SENTENCES)(
    '[T04] [F04] "$words": each gets its answer in one line, with no offer, and a yes sends nothing',
    async ({ words, asks, topics, says, totalSaid, about }) => {
      const call = await callAfter(null);
      const heard = await call.say(words, reply(asks, topics));
      expect(heard).toHaveLength(1);
      const [line = ''] = heard;
      for (const part of says) expect(line).toContain(part);
      expect(amountsIn(line)).toEqual(totalSaid === true ? [total(BILLS.sample)] : []);
      expect(line).not.toMatch(/Ask the cashier|Please say yes|one request at a time|\?/);
      expectOnlyNamed(line, about);
      await expectNothingComesOfAYes(call);
    },
  );

  it.each([
    ['Why are there two coffees, and what is the total?', 'count first'],
    ['What is the total, and why are there two coffees?', 'total first'],
  ] as const)(
    '[T04] [F02] "%s": the answers come in the order asked, the %s',
    async (words, order) => {
      const call = await callAfter(null);
      const heard = await call.say(words, reply([{ ask: 'total' }], [topic('coffee')]));
      // The same line as for the two questions asked as such, in that order.
      const asks: readonly Asked[] = [{ ask: 'quantity', items: ['coffee'] }, { ask: 'total' }];
      const plain = await callAfter(null);
      const plainly = reply(order === 'count first' ? asks : asks.toReversed());
      expect(heard).toEqual(await plain.say(words, plainly));
      expect(heard).toHaveLength(1);
      const [line = ''] = heard;
      expect(amountsIn(line)).toEqual([total(BILLS.sample)]);
      expect(line).toContain(COUNT);
      if (order === 'count first') expect(line.startsWith(COUNT), line).toBe(true);
      else expect(line.endsWith(COUNT), line).toBe(true);
      await expectNothingComesOfAYes(call);
    },
  );

  it.each(['tea', 'bread', 'none'] as const)(
    '[T04] [F04] "What is my total, and why are there two coffees?" with the item %s in the topic: the total, and nothing of an item that was not asked about',
    async (given) => {
      const call = await callAfter(null);
      const heard = await call.say(
        'What is my total, and why are there two coffees?',
        reply([{ ask: 'total' }], [topic(given === 'none' ? undefined : given)]),
      );
      expect(heard).toHaveLength(1);
      const [line = ''] = heard;
      expect(amountsIn(line)).toEqual([total(BILLS.sample)]);
      expect(line).toContain("I'm not sure which item you mean. Please ask about it by name.");
      expect(line).not.toMatch(/Ask the cashier|on the register/);
      expectOnlyNamed(line, []);
      await expectNothingComesOfAYes(call);
    },
  );
});

describe('[T04] a question taken for a topic, beside a request that comes first', () => {
  it.each([
    ['Remove the bread. Why are there two coffees?', 'bread', 'coffee'],
    ['Remove the bread. Is the tea strong?', 'bread', 'tea'],
    ['Take off the tea, and how many coffees are there?', 'tea', 'coffee'],
  ] as const)(
    '[T04] [F04] "%s": the removal alone is read back and sent, and nothing is drafted for the question',
    async (words, removed, asked) => {
      const request = remove(removed);
      const reading = readbackOf(BILLS.sample, request);
      const call = await callAfter(null);
      const heard = await call.say(words, proposing(request, topic(asked)));
      expect(heard.at(-1)).toBe(reading);
      const before = heard.slice(0, -1).join(' ');
      expect(before).not.toMatch(/Ask the cashier|Please say yes/);
      expectOnlyNamed(before, [asked]);
      expectReading(call, reading);
      expect(draftsOf(call)).toBe(1);
      await heardOut(call);
      await call.say('Yes.');
      expectSentAlone(call, BILLS.sample, request);
      await expectSentOnly(call);
    },
  );

  async function expectSentOnly(call: Awaited<ReturnType<typeof callAfter>>): Promise<void> {
    await call.h.settle(3_000);
    await call.press('1');
    expect(call.done()).toEqual({ ...NOTHING_DONE, drafted: 1, sent: 1 });
    expect(draftsOf(call)).toBe(1);
  }
});

describe('[T04] a removal of each of the two coffees in the reply, when the words say only "coffee"', () => {
  const BOTH = [
    ['the instant one first', [remove('coffee'), remove('filter')]],
    ['the filter one first', [remove('filter'), remove('coffee')]],
  ] as const;
  const bill = BILLS.bothCoffees;

  it.each(
    BOTH.flatMap(([order, requests]) =>
      (
        [
          ['The instant one.', 'coffee'],
          ['The filter one.', 'filter'],
        ] as const
      ).map(([answer, item]) => ({ order, requests, answer, item })),
    ),
  )(
    '[T04] [F04] "Remove coffee." with $order: only the question which coffee; "$answer" is read back, and a yes sends that one request',
    async ({ requests, answer, item }) => {
      const call = await callAfter(null, 'bothCoffees');
      const heard = await call.say('Remove coffee.', proposing(...requests));
      expect(heard).toEqual([expect.stringMatching(WHICH_COFFEE)]);
      expect(draftsOf(call)).toBe(0);
      expect(waits(call)).toBe(false);

      const reading = readbackOf(bill, remove(item));
      expect(await call.say(answer, proposing(remove(item)))).toEqual([reading]);
      await heardOut(call);
      expect(call.done().sent).toBe(0);
      await call.say('Yes.');
      expectSentAlone(call, bill, remove(item));
      await call.h.settle(3_000);
      await call.press('1');
      expectSentAlone(call, bill, remove(item));
    },
  );

  it.each(BOTH)(
    '[T04] "remove the coffee please" with %s: nothing is named as still to be asked',
    async (_order, requests) => {
      const call = await callAfter(null, 'bothCoffees');
      const heard = await call.say('remove the coffee please', proposing(...requests));
      expect(heard).toEqual([expect.stringMatching(WHICH_COFFEE)]);
      await expectNothingComesOfAYes(call);
    },
  );

  it.each([
    [
      'Remove coffee and remove the filter coffee.',
      [remove('coffee'), remove('filter')],
      'removing filter coffee',
    ],
    [
      'Remove coffee, and check the price of the filter coffee.',
      [remove('coffee'), { do: 'checkPrice', items: ['filter'] }],
      'the price of filter coffee',
    ],
  ] satisfies [string, Proposed[], string][])(
    '[T04] [F04] "%s": the second request, which the words hold too, is still named, and nothing is sent by it',
    async (words, requests, left) => {
      const call = await callAfter(null, 'bothCoffees');
      const heard = await call.say(words, proposing(...requests));
      expect(LEFT.exec(heard[0] ?? '')?.[1]).toBe(left);
      expect(heard).toHaveLength(2);
      expect(heard[1]).toMatch(/\binstant coffee\b/i);
      expect(call.done().sent).toBe(0);
    },
  );

  it('[T04] [F04] "Remove coffee and remove the tea.": the tea is named, and the call asks which coffee', async () => {
    const call = await callAfter(null, 'bothCoffees');
    const heard = await call.say(
      'Remove coffee and remove the tea.',
      proposing(remove('coffee'), remove('tea')),
    );
    expect(heard).toHaveLength(2);
    expect(LEFT.exec(heard[0] ?? '')?.[1]).toBe('removing tea');
    expect(heard[1]).toMatch(WHICH_COFFEE);
    await expectNothingComesOfAYes(call);
  });
});
