import { describe, expect, it } from 'vitest';

import {
  MODES,
  NOT_UNDERSTOOD,
  UNSUPPORTED,
  callOn,
  heardOut,
  type OpenCall,
} from './call-open-support.js';
import {
  WHICH_COFFEE,
  add,
  additionQuestion,
  callCashier,
  draftsOf,
  expectAskedAgain,
  expectNothingDrafted,
  expectNothingSentWithoutAYes,
  expectQuestionKept,
  expectReadBackAndSent,
  intent,
  lacksCount,
  type Put,
} from './more-requests-open-support.js';
import { proposing, skuOf, type ItemName, type Proposed } from './open-support.js';

/*
 * Whole calls on which the model puts a request in another way than the caller asked it
 * (docs/FEATURES.md, F04, acceptance criteria 19 and 20; docs/TEST_PLAN.md, T04 and T06). Nothing is
 * read back that the model did not propose: the caller is asked to say it again, a 1 and a yes after
 * that send nothing, and the same words are read back and sent by one yes once the model proposes what
 * they ask for.
 */

const SAY_AGAIN = "Sorry, I didn't catch that. Please say it again.";
const WITH_THE_KEYS =
  "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.";
const FEWER_WORDS = 'I could not use all of what you said. Please say it again in fewer words.';

const of = (to: Proposed['do'], item: ItemName, number = 0): Put => ({
  how: `${to} ${item} ${String(number)}`,
  answers: proposing({ do: to, items: [item], number }),
});
const ONE = of('setQuantity', 'filter', 1);
const LACKS_ITEM: Put = {
  how: 'a clarify for an item',
  answers: intent({ kind: 'clarify', change: 'item' }),
};

/** Every reply here holds something else than the addition of a filter coffee. */
const WITHOUT_IT: readonly Put[] = [
  ONE,
  of('setQuantity', 'filter', 5),
  of('changeQuantity', 'filter', 1),
  of('changeQuantity', 'filter', -1),
  of('remove', 'filter'),
  of('checkPrice', 'filter'),
  of('checkDiscount', 'filter'),
  of('changeQuantity', 'tea', 1),
  { how: 'a plain clarify', answers: NOT_UNDERSTOOD },
  LACKS_ITEM,
  { how: 'a clarify for a count', answers: intent({ kind: 'clarify', change: 'count' }) },
  { how: 'a clarify for the count of it', answers: lacksCount('filter') },
  { how: 'what the call cannot do', answers: UNSUPPORTED },
  { how: 'the end of the call', answers: intent({ kind: 'finish' }) },
];

describe('[T04] "add a filter coffee" and a model that does not propose the addition', () => {
  it.each(MODES)(
    '[T04] [T06] on a %s call a quantity of one drafts nothing, and the addition after it is read back and sent by one yes',
    async (mode) => {
      const call = await callOn('sample', mode);
      await expectAskedAgain(call, await call.say('add a filter coffee', ONE.answers));
      const heard = await call.say('add a filter coffee', proposing(add('filter', 1)));
      await expectReadBackAndSent(call, heard, 'filter', 1);
    },
  );

  it.each(WITHOUT_IT)(
    '[T04] the caller is asked to say it again, the second time with the keys, and nothing is drafted: $how',
    async ({ answers }) => {
      const call = await callOn('sample');
      expect(await call.say('add a filter coffee', answers)).toEqual([SAY_AGAIN]);
      expect(await call.say('add a filter coffee', answers)).toEqual([WITH_THE_KEYS]);
      expectNothingDrafted(call);
    },
  );
});

describe('[T06] after a request that was not all kept', () => {
  const TASKS = [
    `Add a coffee. ${'I am at the counter now and my daughter waits outside in the car. '.repeat(3)}`,
    `Add a coffee.${' Um.'.repeat(50)}`,
  ];

  /** The call has asked which coffee, after words that are longer than what is kept of them. */
  async function askedWhich(task: string): Promise<OpenCall> {
    expect(task.length).toBeGreaterThan(200);
    const call = await callOn('empty');
    expect(await call.say(task, LACKS_ITEM.answers)).toEqual([expect.stringMatching(WHICH_COFFEE)]);
    return call;
  }

  it.each(
    ['I want the filter coffee.', 'Add the filter one.', 'Give me two filter coffees.'].flatMap(
      (words) =>
        [
          LACKS_ITEM,
          of('setQuantity', 'filter', words.includes('two') ? 2 : 1),
          of('changeQuantity', 'filter', words.includes('two') ? 2 : 1),
          { how: 'a plain clarify', answers: NOT_UNDERSTOOD },
        ].map((put) => ({ words, ...put })),
    ),
  )(
    '[T04] [T06] "$words" drafts nothing, and the addition after it is read back and sent by one yes: $how',
    async ({ words, answers }) => {
      for (const task of TASKS) {
        const call = await askedWhich(task);
        await expectAskedAgain(call, await call.say(words, answers));
        const heard = await call.say('add a filter coffee', proposing(add('filter', 1)));
        await expectReadBackAndSent(call, heard, 'filter', 1);
      }
    },
  );

  it('[T06] a bare answer is asked for in fewer words, and a 1 or a yes after it sends nothing, when the model proposes the addition', async () => {
    for (const task of TASKS) {
      const call = await askedWhich(task);
      expect(await call.say('The filter one.', proposing(add('filter', 1)))).toEqual([FEWER_WORDS]);
      expectNothingDrafted(call);
      await call.press('1');
      await call.say('Yes.', UNSUPPORTED);
      expectNothingDrafted(call);
    }
  });
});

describe('[T06] words of which a part was cut or taken out', () => {
  it.each([
    { part: 'cut', words: `add a filter coffee${' um'.repeat(100)}` },
    { part: 'taken out', words: `add a filter coffee ${'4'.repeat(16)}` },
  ])(
    '[T06] a part is $part: the caller is asked for fewer words, and nothing is drafted or sent, whatever the model gives',
    async ({ words }) => {
      for (const { how, answers } of [...WITHOUT_IT, of('add', 'filter', 1)]) {
        const call = await callOn('sample');
        expect(await call.say(words, answers), how).toEqual([FEWER_WORDS]);
        await call.press('1');
        await call.say('Yes.', UNSUPPORTED);
        expectNothingDrafted(call);
      }
    },
  );
});

describe('[F04] words that take away an item of the store, and a model that adds it', () => {
  it.each(
    [
      'Remove the filter coffee.',
      'Take off the filter coffee.',
      'Get rid of the filter coffee.',
    ].flatMap((words) => [1, 2].map((quantity) => ({ words, quantity }))),
  )(
    '[F04] [T06] "$words" is not on the bill, and a yes and a 1 after it send nothing, when the model adds $quantity',
    async ({ words, quantity }) => {
      const call = await callOn('sample');
      expect(await call.say(words, proposing(add('filter', quantity)))).toEqual([
        'Filter coffee is not on the bill.',
      ]);
      expectNothingDrafted(call);
      await call.say('Yes.', UNSUPPORTED);
      await call.press('1');
      expectNothingDrafted(call);
    },
  );
});

describe('[T04] the limits of the check of a proposed addition, on a whole call', () => {
  const COFFEE_TASK = 'Add a coffee.';

  /** The call has asked which coffee to add, with nothing on the bill; a tea in the words is asked about too. */
  async function askedAfter(task: string): Promise<OpenCall> {
    const call = await callOn('empty');
    expect(await call.say(task, LACKS_ITEM.answers)).toEqual([
      task.includes('tea')
        ? 'Which item do you mean: instant coffee, tea or filter coffee?'
        : expect.stringMatching(WHICH_COFFEE),
    ]);
    return call;
  }

  /** The addition was read back first, whatever is named as left behind it. */
  function expectReadBack(call: OpenCall, heard: readonly string[], quantity: number): void {
    const question = additionQuestion('filter', quantity).source.slice(1, -1);
    expect(heard.join(' ')).toMatch(new RegExp(question));
    expect(draftsOf(call)).toBe(1);
  }

  it.each([
    'Remove the tea and the filter coffee.',
    'Swap the tea for a filter coffee.',
    'Make the filter coffee one.',
    'Add many filter coffees.',
    'Add a lot of filter coffees.',
    'Reduce the filter coffee.',
    'I want less filter coffee.',
  ])(
    '[T04] [T06] a limit: "%s" is read back as the addition of one that the model proposes, and nothing is sent without a yes or a 1',
    async (words) => {
      const call = await callOn('sample');
      const heard = await call.say(words, proposing(add('filter', 1)));
      expectReadBack(call, heard, 1);
      if (words.startsWith('Remove')) expect(heard.join(' ')).toMatch(/\bremoving tea\b/i);
      if (words.startsWith('Swap')) expect(heard.join(' ')).not.toMatch(/\btea\b/i);
      await expectNothingSentWithoutAYes(call);
    },
  );

  it('[T04] [T06] "Take the tea off and a filter coffee please." is read back as the addition that the model proposes, and nothing is sent without a yes or a 1', async () => {
    const call = await callOn('sample');
    const words = 'Take the tea off and a filter coffee please.';
    expectReadBack(call, await call.say(words, proposing(add('filter', 1))), 1);
    await expectNothingSentWithoutAYes(call);
  });

  it.each([
    { task: 'Add two teas and a coffee.', words: 'The filter one.', quantity: 2 },
    { task: 'Add two more. Also a coffee.', words: 'The filter one.', quantity: 2 },
    { task: COFFEE_TASK, words: 'Filter coffee, I changed my mind.', quantity: 1 },
  ])(
    '[T04] [T06] a limit: after "$task" "$words" is read back as $quantity when the model proposes that, a no ends it, and nothing is sent',
    async ({ task, words, quantity }) => {
      const call = await askedAfter(task);
      const heard = await call.say(words, proposing(add('filter', quantity)));
      expectReadBack(call, heard, quantity);
      await expectNothingSentWithoutAYes(call);
    },
  );

  it.each(['Add two teas and a coffee.', 'Add two more. Also a coffee.'])(
    '[T04] [T06] after "%s" "The filter one." is asked for again when the model proposes one',
    async (task) => {
      const call = await askedAfter(task);
      await expectAskedAgain(call, await call.say('The filter one.', proposing(add('filter', 1))));
    },
  );

  it.each(['Is there filter coffee?', 'I already took a filter coffee.'])(
    '[T04] [T06] "%s" by itself is no request, and a yes and a 1 after it send nothing, when the model proposes the addition',
    async (words) => {
      const call = await callOn('sample');
      expect(await call.say(words, proposing(add('filter', 1)))).toEqual([
        'I did not take that as a request. Nothing was sent.',
      ]);
      await call.say('Yes.', UNSUPPORTED);
      await call.press('1');
      expectNothingDrafted(call);
    },
  );

  it.each([
    'Is there filter coffee?',
    'Do you have the filter one?',
    'I already took a filter coffee.',
    'I have the filter one at home.',
    'Filter coffee another time.',
    // The call cannot tell these from a question or a report, so its own question stays open.
    'It is the filter one.',
    'That would be the filter one.',
    'The filter one?',
  ])(
    '[T04] [T06] "%s" in answer to which coffee is asked for again, a 1 and a yes after it send nothing, and the question stays open, when the model proposes the addition',
    async (words) => {
      const call = await askedAfter(COFFEE_TASK);
      await expectAskedAgain(call, await call.say(words, proposing(add('filter', 1))));

      const again = await askedAfter(COFFEE_TASK);
      expect(await again.say(words, proposing(add('filter', 1)))).toEqual([SAY_AGAIN]);
      await expectQuestionKept(again);
    },
  );

  /** The call has asked which coffee to remove, and then the line of the filter coffee has gone. */
  async function lineGone(): Promise<OpenCall> {
    const call = await callOn('bothCoffees');
    expect(await call.say('Remove coffee.', NOT_UNDERSTOOD)).toEqual([
      expect.stringMatching(WHICH_COFFEE),
    ]);
    call.h.fakes.register.setQuantity(skuOf('filter'), 0);
    await call.h.settle(10_000);
    return call;
  }

  it.each(['The filter one.', 'Filter coffee.'])(
    '[T04] [T06] "%s" in answer to which coffee to remove is not on the bill once its line has gone, and a yes and a 1 after it send nothing, when the model proposes the addition',
    async (words) => {
      const call = await lineGone();
      expect(await call.say(words, proposing(add('filter', 1)))).toEqual([
        'Filter coffee is not on the bill.',
      ]);
      await call.say('Yes.', UNSUPPORTED);
      await call.press('1');
      expectNothingDrafted(call);
    },
  );

  it('[T04] "I want the filter coffee." in the same place is read back and sent by one yes', async () => {
    const call = await lineGone();
    const heard = await call.say('I want the filter coffee.', proposing(add('filter', 1)));
    await expectReadBackAndSent(call, heard, 'filter', 1);
  });
});

describe('[T04] a request for help about an item that the model got wrong', () => {
  it.each(MODES)(
    '[T04] [T06] on a %s call nothing is drafted, a 1 and a yes send nothing, and the right item after it is sent by one yes',
    async (mode) => {
      const call = await callOn('sample', mode);
      const words = 'ask the cashier about the tea';
      const wrong = await call.say(words, proposing(callCashier('itemQuestion', 'rice')));
      await expectAskedAgain(call, wrong);
      const [question = ''] = await call.say(words, proposing(callCashier('itemQuestion', 'tea')));
      expect(question).toMatch(/^Ask the cashier\b.*\btea\b/);
      await heardOut(call);
      expect(call.done().sent, 'sent before the yes').toBe(0);
      await call.say('Yes.');
      const lineId = call.h.fakes.register.line('TEA')?.lineId;
      expect(lineId).toBeDefined();
      expect(call.h.fakes.requests.sent()).toMatchObject([
        { kind: 'topic', topic: 'itemQuestion', lineId },
      ]);
    },
  );
});
