import { describe, expect, it } from 'vitest';

import { NOT_UNDERSTOOD, UNSUPPORTED, callOn, type OpenCall } from './call-open-support.js';
import {
  NO_REQUEST_FOUND,
  SAY_AGAIN,
  add,
  additionQuestion,
  expectAskedAgain,
  expectNothingDrafted,
  expectNothingSentWithoutAYes,
  expectQuestionKept,
  expectReadBackAndSent,
  intent,
  type Put,
} from './more-requests-open-support.js';
import { proposing } from './open-support.js';

/*
 * What the words before the call's question "Which coffee do you mean: instant coffee or filter coffee?"
 * have to do with the answer to it (docs/TEST_PLAN.md, T04 and T06; docs/FEATURES.md, F04). However
 * plainly the caller asked for a coffee, the answer adds nothing when the model finds no request in it:
 * the caller is asked to say it again, and the question stays open. When the model proposes the
 * addition, it is read back with the number that was said for it, or one.
 */

const READS_AN_ADDITION = /Ask the cashier to add/;
/** With a second item in the words, the question is about that one too. */
const ASKS_WHICH =
  /^Which (?:coffee|item) do you mean: (?=.*\binstant coffee\b)(?=.*\bfilter coffee\b).*\?$/;
/** The reply to the first words, with which the call asks for the item. */
const WHICH_ITEM = intent({ kind: 'clarify', change: 'item' });

/** The caller says this with nothing on the bill, and the model leaves the item open. */
async function after(task: string): Promise<{ call: OpenCall; asked: boolean }> {
  const call = await callOn('empty');
  const heard = await call.say(task, WHICH_ITEM);
  expectNothingDrafted(call);
  return { call, asked: heard.length === 1 && ASKS_WHICH.test(heard[0] ?? '') };
}

interface Task {
  readonly task: string;
  /** Whether the call asks which coffee is meant. */
  readonly asks: boolean;
}

const asking = (task: string): Task => ({ task, asks: true });
/** The call takes the words for no request, so there is no question for the answer to belong to. */
const notAsking = (task: string): Task => ({ task, asks: false });

const ABOUT_A_COFFEE: readonly Task[] = [
  asking('I need to think about the coffee.'),
  asking('My son said add a coffee.'),
  asking('Add two teas and a coffee.'),
  notAsking('I like coffee.'),
  asking('I need coffee for my mother, she said.'),
  notAsking('They told me to add a coffee.'),
  notAsking('Should I add a coffee.'),
  asking('Put a coffee on the bill.'),
  // Words of somebody else, and reports.
  notAsking('My daughter wants a coffee.'),
  notAsking('He asked me to get a coffee.'),
  notAsking('I was going to add a coffee.'),
  notAsking('I already have a coffee at home.'),
  // Conditions.
  asking('Add a coffee if it is cheap.'),
  asking('If you have it, add a coffee.'),
  // The beginning of a request with something else before or behind the item.
  notAsking('Can I have a look at the coffee.'),
  notAsking('I want to know about the coffee.'),
  asking('Can you add a coffee for him.'),
  notAsking('I need to buy a coffee tomorrow.'),
  asking('I want a coffee after this.'),
  asking('I need a break and a coffee.'),
  // A second item, a second number, and numbers that are none to add.
  asking('Add a loaf of bread and a coffee.'),
  asking('Add a coffee and two teas.'),
  asking('Add two or three coffees.'),
  notAsking('Add zero coffees.'),
  asking('Add a hundred coffees.'),
  // Other marks than a sentence has, and a question mark where no question was put.
  asking('Add 50% coffee.'),
  asking('Add -2 coffees.'),
  notAsking('Add a coffee?'),
  asking('I want a coffee?'),
  notAsking('Give me a coffee?'),
  asking('Can I have? A coffee.'),
  asking('Could you add? A coffee.'),
];

const PLAIN_ANSWERS = [
  { answer: 'The filter one.', number: 1 },
  { answer: 'Filter coffee.', number: 1 },
  { answer: 'Two packets of filter coffee.', number: 2 },
];
/** With no question before it, an item said with a number can be a request of its own. */
const answersTo = ({ asks }: Task): typeof PLAIN_ANSWERS =>
  asks ? PLAIN_ANSWERS : PLAIN_ANSWERS.filter(({ number }) => number === 1);

describe('[T04] after words that ask for no coffee, for one on a condition, or for something else too', () => {
  describe.each(ABOUT_A_COFFEE)(
    '[T04] "$task" (the call asks which coffee: $asks)',
    ({ task, asks }) => {
      it.each(
        answersTo({ task, asks }).flatMap((plain) =>
          NO_REQUEST_FOUND.map((put) => ({ ...plain, ...put })),
        ),
      )(
        '[T04] [T06] "$answer" adds nothing, and a 1 or a yes after it sends nothing, when the model gives $how',
        async ({ answer, answers }) => {
          const { call, asked } = await after(task);
          if (asks) expect(asked, 'the call asks which coffee').toBe(true);
          const heard = await call.say(answer, answers);
          expect(heard).not.toEqual([]);
          expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
          expectNothingDrafted(call);
          if (asks) expect(heard).toEqual([SAY_AGAIN]);
          await call.press('1');
          await call.say('Yes.', UNSUPPORTED);
          expectNothingDrafted(call);
        },
      );

      it.each(answersTo({ task, asks }))(
        '[T04] [T06] "$answer" sends nothing without a yes or a 1, when the model proposes the addition itself',
        async ({ answer, number }) => {
          const { call } = await after(task);
          expect(await call.say(answer, proposing(add('filter', number)))).not.toEqual([]);
          await expectNothingSentWithoutAYes(call);
        },
      );
    },
  );
});

describe('[T04] a number said of another item is not the number of the coffee', () => {
  const REPLIES: readonly (Put & { readonly proposesIt: boolean })[] = [
    ...NO_REQUEST_FOUND.map((put) => ({ ...put, proposesIt: false })),
    ...[0, 1].map((number) => ({
      how: `an addition of it with the number ${String(number)}`,
      answers: proposing(add('filter', number)),
      proposesIt: true,
    })),
  ];

  it.each(
    [
      'Add two teas and a coffee.',
      'Add a coffee and two teas.',
      'Add two boxes of tea and a coffee.',
    ].flatMap((task) => REPLIES.map((put) => ({ task, ...put }))),
  )(
    '[T04] after "$task", "The filter one." is never read back as two, and only as one when that is proposed, when the model gives $how',
    async ({ task, answers, proposesIt }) => {
      const { call } = await after(task);
      const heard = (await call.say('The filter one.', answers)).join(' ');
      expect(heard).not.toBe('');
      expect(heard).not.toMatch(/to add two\b/);
      if (!proposesIt) expect(heard).not.toMatch(READS_AN_ADDITION);
      else if (READS_AN_ADDITION.test(heard)) expect(heard).toMatch(additionQuestion('filter', 1));
      expect(call.done().sent).toBe(0);
    },
  );

  const POINTS_ELSEWHERE = [
    'Add two more. Also a coffee.',
    'I want two of those. Also a coffee.',
    'Give me two of them, a coffee too.',
  ];

  it.each(POINTS_ELSEWHERE.flatMap((task) => NO_REQUEST_FOUND.map((put) => ({ task, ...put }))))(
    '[T04] [T06] after "$task", "The filter one." is asked for again, and a 1 or a yes after it sends nothing, when the model gives $how',
    async ({ task, answers }) => {
      const { call, asked } = await after(task);
      expect(asked, 'the call asks which coffee').toBe(true);
      await expectAskedAgain(call, await call.say('The filter one.', answers));
    },
  );

  // The number 0 stands for none said. Whether the two is the number of the coffee is not clear here.
  it.each(POINTS_ELSEWHERE.flatMap((task) => [0, 1].map((number) => ({ task, number }))))(
    '[T04] [T06] after "$task", "The filter one." is read back as one or asked for again, never as two, and nothing is sent without a yes or a 1, when the model proposes the addition with the number $number',
    async ({ task, number }) => {
      const { call, asked } = await after(task);
      expect(asked, 'the call asks which coffee').toBe(true);
      const heard = await call.say('The filter one.', proposing(add('filter', number)));
      expect(heard).toHaveLength(1);
      const [line = ''] = heard;
      if (line !== SAY_AGAIN) expect(line).toMatch(additionQuestion('filter', 1));
      await expectNothingSentWithoutAYes(call);
    },
  );
});

describe('[T04] after a request to have one or two coffees', () => {
  const ASKED_AS_A_QUESTION = [
    'Can I have',
    'Can I get',
    'Could I have',
    'Could I get',
    'May I have',
    'Can you add',
    'Could you add',
  ];
  const BEGINNINGS = [
    'Add',
    'I want',
    'I need',
    'I would like',
    "I'd like",
    'I want to add',
    'I need to add',
    'I would like to add',
    "I'd like to add",
    ...ASKED_AS_A_QUESTION,
    'Get me',
    'Give me',
    'I will have',
    "I'll have",
    'I will take',
    "I'll take",
  ];
  const ONE = [
    ...BEGINNINGS.map((beginning) => `${beginning} a coffee.`),
    ...ASKED_AS_A_QUESTION.map((beginning) => `${beginning} a coffee?`),
    'Please add a coffee.',
    'Add a coffee, please.',
    'Can I have a coffee, please?',
    'Um, can I have a coffee, thank you.',
    'Also add a coffee.',
    'Add a coffee too.',
    'Add a coffee as well.',
    'Add some coffee.',
    'Add another coffee.',
    'Add one coffee.',
    'Add a packet of coffee!',
  ];
  const TWO = [
    ...BEGINNINGS.map((beginning) => `${beginning} two coffees.`),
    ...ASKED_AS_A_QUESTION.map((beginning) => `${beginning} two coffees?`),
    'Add 2 coffees.',
    'Add two more coffees, please.',
    'Add two packets of coffee.',
  ];

  const PLAIN = [
    ...ONE.map((task) => ({ task, quantity: 1 })),
    ...TWO.map((task) => ({ task, quantity: 2 })),
  ];

  // The number 0 stands for none said in the answer, which leaves one when none was said before.
  it.each(
    PLAIN.flatMap((plain) =>
      (plain.quantity === 1 ? [0, 1] : [plain.quantity]).map((number) => ({ ...plain, number })),
    ),
  )(
    '[T04] "$task", then "The filter one." is read back as $quantity and sent by the yes, when the model proposes the addition with the number $number',
    async ({ task, quantity, number }) => {
      const { call, asked } = await after(task);
      expect(asked, 'the call asks which coffee').toBe(true);
      const heard = await call.say('The filter one.', proposing(add('filter', number)));
      await expectReadBackAndSent(call, heard, 'filter', quantity);
    },
  );

  it.each(PLAIN.flatMap((plain) => NO_REQUEST_FOUND.map((put) => ({ ...plain, ...put }))))(
    '[T04] [T06] "$task", then "The filter one." is asked for again, and a 1 or a yes after it sends nothing, when the model gives $how',
    async ({ task, answers }) => {
      const { call } = await after(task);
      await expectAskedAgain(call, await call.say('The filter one.', answers));
    },
  );

  it.each(PLAIN)(
    '[T04] "$task", then "The filter one." twice: asked for again when the model finds no request in it, and read back as $quantity when it then proposes the addition',
    async ({ task, quantity }) => {
      const { call } = await after(task);
      expect(await call.say('The filter one.', NOT_UNDERSTOOD)).toEqual([SAY_AGAIN]);
      await expectQuestionKept(call, quantity);
    },
  );

  it.each([
    { answer: 'The filter one.', number: 1 },
    { answer: 'The filter one.', number: 3 },
    { answer: 'Three of the filter one.', number: 2 },
    { answer: 'Three of the filter one.', number: 3 },
  ])(
    '[T04] "Add two coffees.", then "$answer" is no addition, when the model proposes $number',
    async ({ answer, number }) => {
      const { call } = await after('Add two coffees.');
      const heard = await call.say(answer, proposing(add('filter', number)));
      await expectAskedAgain(call, heard);
    },
  );
});
