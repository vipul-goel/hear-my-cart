import { describe, expect, it } from 'vitest';

import {
  NOTHING_DONE,
  UNSUPPORTED,
  callOn,
  expectReading,
  expectSentAlone,
  heardOut,
  readbackOf,
  waits,
} from './call-open-support.js';
import {
  BILLS,
  expectAmounts,
  linePrice,
  proposing,
  reply,
  total,
  unit,
  type Asked,
  type ItemName,
  type Proposed,
} from './open-support.js';

/*
 * More than one task in a sentence, on a whole call. First the answers, then what is still to be
 * asked, both in one line; then the first request, exactly as if it had been said alone. The
 * request that was left is never made by a yes.
 */

const { sample } = BILLS;

const remove = (item: ItemName): Proposed => ({ do: 'remove', items: [item] });
const setTo = (item: ItemName, number: number): Proposed => ({
  do: 'setQuantity',
  items: [item],
  number,
});
const priceOf = (item: ItemName): Proposed => ({ do: 'checkPrice', items: [item] });
const discountOn = (item: ItemName): Proposed => ({ do: 'checkDiscount', items: [item] });

/** The line that names what was left, word for word. */
const left = (parts: string): string =>
  `I take one request at a time. Please ask again afterwards about ${parts}.`;
const THREE_AT_A_TIME = 'I can answer three questions at a time. Please ask the rest again.';

interface Several {
  readonly words: string;
  readonly asks?: readonly Asked[];
  readonly requests: readonly [Proposed, ...Proposed[]];
  /** The amounts of the answers, in the order in which they must be said. */
  readonly answers?: readonly number[];
  readonly names?: string;
  readonly more?: true;
}

const READ_BACK: readonly Several[] = [
  {
    words: 'how much is the rice and also remove the bread',
    asks: [{ ask: 'linePrice', items: ['rice'] }],
    requests: [remove('bread')],
    answers: [linePrice(sample, 'rice')],
  },
  {
    words: 'please take out the tea and tell me what is my total',
    asks: [{ ask: 'total' }],
    requests: [remove('tea')],
    answers: [total(sample)],
  },
  {
    words: 'take the tea out and make the coffee one',
    requests: [remove('tea'), setTo('coffee', 1)],
    names: 'the quantity of instant coffee',
  },
  {
    words: 'coffee make it one and bread i do not want',
    requests: [setTo('coffee', 1), remove('bread')],
    names: 'removing bread',
  },
  {
    words: 'remove the bread check the price of rice and put one more tea',
    requests: [
      remove('bread'),
      priceOf('rice'),
      { do: 'changeQuantity', items: ['tea'], number: 1 },
    ],
    names: 'the price of rice and the quantity of tea',
  },
  {
    words: 'get the bread price checked and give me the rice offer',
    requests: [priceOf('bread'), discountOn('rice')],
    names: 'the discount on rice',
  },
  {
    words:
      'what is the tea price what is the total and then remove the rice and check the coffee price',
    asks: [{ ask: 'unitPrice', items: ['tea'] }, { ask: 'total' }],
    requests: [remove('rice'), priceOf('coffee')],
    answers: [unit('tea'), total(sample)],
    names: 'the price of instant coffee',
  },
  {
    words:
      'how much is the tea how much is the rice what is the total how many things is it and drop the bread',
    asks: [
      { ask: 'unitPrice', items: ['tea'] },
      { ask: 'unitPrice', items: ['rice'] },
      { ask: 'total' },
      { ask: 'itemCount' },
    ],
    requests: [remove('bread')],
    answers: [unit('tea'), unit('rice'), total(sample)],
    more: true,
  },
];

describe('[T04] several tasks in one sentence on a call', () => {
  it.each(READ_BACK.map((entry) => [entry.words, entry] as const))(
    '[F04] "%s": answers, what is left, and the first request as if said alone',
    async (words, { asks = [], requests, answers = [], names, more }) => {
      const [first] = requests;
      const reading = readbackOf(sample, first);
      const call = await callOn('sample');
      const heard = await call.say(words, reply(asks, requests));

      expect(heard, 'one line before the readback, and the readback last').toHaveLength(2);
      const [before = '', question] = heard;
      expect(question).toBe(reading);
      expectAmounts(before, answers);
      if (names === undefined) expect(before).not.toContain('one request at a time');
      else expect(before.endsWith(left(names)), before).toBe(true);
      if (asks.length === 0 && names !== undefined) expect(before).toBe(left(names));
      expect(before.includes(THREE_AT_A_TIME), before).toBe(more === true);
      expect(before, 'only the question of the request asks for an answer').not.toContain('?');

      expectReading(call, reading);
      expect(call.done()).toEqual({ drafted: 1, sent: 0, withdrawn: 0 });
      await call.say('Yes.');
      expect(call.done().sent, 'a yes before the end of the reading').toBe(0);
      await heardOut(call);
      await call.say('Yes.');
      expectSentAlone(call, sample, first);

      for (const yes of ['Yes.', 'yes please', 'go on', 'and the other one too']) {
        await call.say(yes, UNSUPPORTED);
        await call.press('1');
      }
      expectSentAlone(call, sample, first);
      expect(call.done().drafted, 'the request that was left').toBe(1);
      expect(waits(call)).toBe(false);
    },
  );

  it.each([
    [
      'take out the filter coffee and also take off the bread',
      [remove('filter'), remove('bread')],
      left('removing bread'),
      'Filter coffee is not on the bill.',
    ],
    [
      'put two hundred loaves of bread and take away the tea',
      [setTo('bread', 200), remove('tea')],
      left('removing tea'),
      'A quantity must be from zero to ninety-nine. Nothing was sent.',
    ],
    [
      'keep one box of tea and remove the bread',
      [setTo('tea', 1), remove('bread')],
      left('removing bread'),
      'Nothing was sent. The bill shows one box of tea.',
    ],
    [
      'i want less coffee and remove the tea',
      [{ do: 'changeQuantity', items: ['coffee'], number: 0 }, remove('tea')],
      left('removing tea'),
      'How many should remain?',
    ],
  ] satisfies [string, Proposed[], string, string][])(
    '[T04] "%s": the first is refused or asked about, and the second is not taken up in its place',
    async (words, requests, leftLine, ofTheFirst) => {
      const call = await callOn('sample');
      expect(await call.say(words, reply([], requests))).toEqual([leftLine, ofTheFirst]);
      expect(waits(call)).toBe(false);
      await call.say('Yes.', UNSUPPORTED);
      await call.press('1');
      expect(call.done()).toEqual(NOTHING_DONE);
    },
  );

  it('[F04] the request that was left is taken up when it is asked for again, with a yes of its own', async () => {
    const call = await callOn('sample');
    await call.say(
      'take the tea out and make the coffee one',
      proposing(remove('tea'), setTo('coffee', 1)),
    );
    await call.say('No.');
    expect(call.done().sent).toBe(0);
    const reading = readbackOf(sample, setTo('coffee', 1));
    expect(await call.say('make the coffee one', proposing(setTo('coffee', 1)))).toEqual([reading]);
    await heardOut(call);
    expect(call.done().sent).toBe(0);
    await call.say('Yes.');
    expectSentAlone(call, sample, setTo('coffee', 1));
  });

  it('[T04] while a request waits, a sentence with two others replaces it by the first alone', async () => {
    const call = await callOn('sample');
    await call.say('Remove the tea.', proposing(remove('tea')));
    await heardOut(call);
    const heard = await call.say(
      'remove the bread and check the price of rice',
      proposing(remove('bread'), priceOf('rice')),
    );
    const reading = readbackOf(sample, remove('bread'));
    expect(heard.at(-1)).toBe(reading);
    expect(heard).toContain(left('the price of rice'));
    expect(heard).toContain('Your request for tea was cancelled. Nothing was sent.');
    expect(call.done().sent).toBe(0);
    await heardOut(call);
    await call.say('Yes.');
    expectSentAlone(call, sample, remove('bread'));
  });

  it('[F02] five questions: three answers in one line, and the word that there were more', async () => {
    const call = await callOn('sample');
    const heard = await call.say(
      'what is the total how much is the tea how much is the bread what is the cheapest and how many things',
      reply([
        { ask: 'total' },
        { ask: 'unitPrice', items: ['tea'] },
        { ask: 'unitPrice', items: ['bread'] },
        { ask: 'cheapest' },
        { ask: 'itemCount' },
      ]),
    );
    expect(heard).toHaveLength(1);
    expectAmounts(heard.join(' '), [total(sample), unit('tea'), unit('bread')]);
    expect(heard[0]?.endsWith(THREE_AT_A_TIME)).toBe(true);
    expect(call.done()).toEqual(NOTHING_DONE);
  });
});
