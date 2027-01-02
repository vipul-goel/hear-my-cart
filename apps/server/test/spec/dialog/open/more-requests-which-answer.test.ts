import { describe, expect, it } from 'vitest';

import type { ModelReply } from '../resolve/resolver-harness.js';
import { HOW_TO_ANSWER, UNSUPPORTED, callOn, heardOut, readbackOf } from './call-open-support.js';
import {
  BY_THE_MOCK,
  CLARIFICATIONS,
  LEFT,
  NOT_UNDERSTOOD_AT_ALL,
  NO_REPLY,
  NO_REQUEST_FOUND,
  SAY_AGAIN,
  WHICH_COFFEE,
  add,
  additionQuestion,
  askedWhich,
  callCashier,
  draftsOf,
  expectAskedAgain,
  expectNothingDrafted,
  expectNothingSentWithoutAYes,
  expectQuestionKept,
  expectReadBackAndSent,
  intent,
  together,
  type Put,
} from './more-requests-open-support.js';
import { proposing, reply, type ItemName, type Proposed } from './open-support.js';

/*
 * Which words are an answer to the call's question "Which coffee do you mean: instant coffee or filter
 * coffee?" (docs/TEST_PLAN.md, T04; docs/FEATURES.md, F04). Only a reply of the model that proposes the
 * addition leads to its readback, however plain the answer is, and that proposal gets the usual checks.
 * When the reply finds no request the caller is asked to say it again, and the question stays open. A
 * refusal or a putting-off is no addition, and another request in the same words goes first.
 */

const READS_AN_ADDITION = /Ask the cashier to add/;

/** The replies that propose something of a request for the filter coffee, the other one or the tea. */
const PROPOSALS: readonly Put[] = [
  { how: 'an addition of the filter coffee', answers: proposing(add('filter')) },
  { how: 'an addition of one filter coffee', answers: proposing(add('filter', 1)) },
  { how: 'an addition of the instant coffee', answers: proposing(add('coffee')) },
  { how: 'an addition of no item', answers: proposing({ do: 'add', items: [] }) },
  {
    how: 'a quantity of one filter coffee',
    answers: proposing({ do: 'setQuantity', items: ['filter'], number: 1 }),
  },
  {
    how: 'one more of the filter coffee',
    answers: proposing({ do: 'changeQuantity', items: ['filter'], number: 1 }),
  },
  {
    how: 'one more of the tea on the bill',
    answers: proposing({ do: 'changeQuantity', items: ['tea'], number: 1 }),
  },
  { how: 'a wish to talk with the cashier', answers: proposing(callCashier('talk')) },
];
const EVERY_REPLY: readonly Put[] = [
  ...PROPOSALS,
  ...NOT_UNDERSTOOD_AT_ALL,
  ...NO_REPLY,
  { how: 'what the call cannot do', answers: UNSUPPORTED },
  BY_THE_MOCK,
];

function replyOf(how: string): ModelReply {
  const put = EVERY_REPLY.find((known) => known.how === how);
  if (put === undefined) throw new Error(`No such reply: ${how}`);
  return put.answers;
}

/** What the call says when it takes up none of the words, in the documents' own lines. */
const TAKES_UP_NOTHING: readonly RegExp[] = [
  /^Sorry, I didn't catch that\. /,
  /^I can't help with that\. /,
  /^You can use the keypad instead\. /,
  /^(?:All right\. |I did not take that as a request\. )?Nothing was sent\.$/,
  /^Which (?:coffee|item) do you mean(?:: .*)?\?$/,
  /^Do you mean (?:instant|filter) coffee\?$/,
  /^How many should remain\?$/,
  /^(?:Instant|Filter) coffee is not on your bill\. The store has it in [^?]*\.$/,
];

describe('[T04] a refusal or a putting-off is no answer to which coffee', () => {
  const SENTENCES = [
    'Filter coffee is not what I want.',
    'Filter coffee never.',
    'Filter coffee not.',
    'Filter coffee, none.',
    'Filter coffee, maybe later.',
    'Filter coffee later.',
    "I don't want the filter coffee.",
    'No filter coffee.',
    'Perhaps the filter coffee.',
    'Filter coffee, not now.',
    'Filter coffee another time.',
    'Forget the filter coffee.',
    'I changed my mind about the filter coffee.',
    'Not the filter one, thanks.',
    'Maybe the filter one.',
    'I am not sure about the filter one.',
    'Filter coffee, no thank you.',
    'I never drink filter coffee.',
  ];

  /*
   * A wrong proposal for words that the application does not know as a refusal can be read back. Then
   * the caller's own no or silence decides, and nothing is sent without a yes or a 1 after it.
   */
  const ADDITIONS = ['an addition of the filter coffee', 'an addition of one filter coffee'];
  const TALK = 'a wish to talk with the cashier';
  const CAN_BE_READ_BACK: readonly { readonly words: string; readonly how: string }[] = [
    ...ADDITIONS.flatMap((how) => [
      { words: 'Filter coffee another time.', how },
      { words: 'Forget the filter coffee.', how },
    ]),
    // The built-in rules take "another" for a wish to have one more, so they propose the addition too.
    { words: 'Filter coffee another time.', how: BY_THE_MOCK.how },
    ...[
      'Filter coffee is not what I want.',
      'Filter coffee never.',
      'Filter coffee not.',
      'Filter coffee, none.',
      'Filter coffee, maybe later.',
      'Filter coffee later.',
      'Perhaps the filter coffee.',
      'Filter coffee another time.',
      'Forget the filter coffee.',
      'Not the filter one, thanks.',
      'Maybe the filter one.',
      'I am not sure about the filter one.',
      'I never drink filter coffee.',
    ].map((words) => ({ words, how: TALK })),
  ];
  const canBeReadBack = (words: string, how: string): boolean =>
    CAN_BE_READ_BACK.some((known) => known.words === words && known.how === how);

  it.each(CAN_BE_READ_BACK.filter(({ how }) => how !== TALK))(
    '[T04] [T06] "$words" sends nothing without a yes or a 1, and a no ends it, when the model makes of it $how',
    async ({ words, how }) => {
      const call = await askedWhich('staffed', ['tea']);
      const heard = (await call.say(words, replyOf(how))).join(' ');
      expect(heard).not.toBe('');
      // Every reply here proposes one, so no other number can be read back.
      if (READS_AN_ADDITION.test(heard)) expect(heard).toMatch(additionQuestion('filter', 1));
      await expectNothingSentWithoutAYes(call);
    },
  );

  it.each(CAN_BE_READ_BACK.filter(({ how }) => how === TALK))(
    '[T04] [T06] "$words" is not read back as an addition and sends nothing without a yes or a 1, when the model makes of it $how',
    async ({ words, how }) => {
      const call = await askedWhich('staffed', ['tea']);
      const heard = await call.say(words, replyOf(how));
      expect(heard).not.toEqual([]);
      expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
      await expectNothingSentWithoutAYes(call);
    },
  );

  describe.each(EVERY_REPLY)('[T04] when the model makes of it $how', ({ how, answers }) => {
    it.each(SENTENCES.filter((words) => !canBeReadBack(words, how)))(
      '[T04] [T06] "%s" is not read back as an addition, drafts nothing, and no yes or 1 after it sends anything',
      async (words) => {
        const call = await askedWhich('staffed', ['tea']);
        const heard = await call.say(words, answers);
        expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
        expectNothingDrafted(call);
        expect(heard).toHaveLength(1);
        const [line = ''] = heard;
        expect(
          TAKES_UP_NOTHING.some((known) => known.test(line)),
          `a line for words that are not taken up: ${line}`,
        ).toBe(true);
        // The call offered the item itself, so that it is not on the bill is no news.
        expect(line).not.toMatch(/is not on the bill/);
        if (NO_REQUEST_FOUND.some((known) => known.how === how))
          expect(line).not.toMatch(/is not on your bill/);
        await call.press('1');
        await call.say('Yes.', UNSUPPORTED);
        expectNothingDrafted(call);
      },
    );
  });
});

interface Answer {
  readonly words: string;
  readonly item: ItemName;
  readonly quantity: number;
}

describe('[T04] a plain answer is the addition only when the model proposes it', () => {
  const one = (words: string, item: ItemName = 'filter'): Answer => ({ words, item, quantity: 1 });
  const two = (words: string, item: ItemName = 'filter'): Answer => ({ words, item, quantity: 2 });
  const ANSWERS: readonly Answer[] = [
    one('the filter one'),
    one('filter'),
    one('filter coffee'),
    one('the filter coffee please'),
    one('um, the filter one'),
    one('that filter kind'),
    one('oh, this filter type, thank you'),
    one('one filter coffee'),
    one('a packet of filter coffee'),
    // The size of the item is no count.
    one('the two hundred gram filter coffee'),
    one('the two hundred gram filter one'),
    two('two filter coffees'),
    two('filter coffee, two'),
    two('filter coffee, two of them'),
    two('two packets of filter coffee'),
    // "One" points at the coffee here and is no count.
    two('two of the filter one'),
    two('two packets of the two hundred gram filter coffee'),
    one('the instant one', 'coffee'),
    two('two instant coffees', 'coffee'),
  ];

  describe.each(ANSWERS)('[T04] "$words"', ({ words, item, quantity }) => {
    // The number 0 stands for none said, which is one.
    it.each(quantity === 1 ? [0, 1] : [quantity])(
      `[T04] is read back as ${String(quantity)} and sent by the yes, when the model proposes the addition with the number %i`,
      async (number) => {
        const call = await askedWhich();
        const heard = await call.say(words, proposing(add(item, number)));
        await expectReadBackAndSent(call, heard, item, quantity);
      },
    );

    it.each(NO_REQUEST_FOUND)(
      '[T04] [T06] is asked for again, and a 1 or a yes after it sends nothing, when the model gives $how',
      async ({ answers }) => {
        const call = await askedWhich();
        await expectAskedAgain(call, await call.say(words, answers));
      },
    );

    it.each(NO_REQUEST_FOUND)(
      '[T04] leaves the question open, so that an answer after it is read back, when the model gives $how',
      async ({ answers }) => {
        const call = await askedWhich();
        await call.say(words, answers);
        expectNothingDrafted(call);
        await expectQuestionKept(call);
      },
    );

    it.each([
      { how: 'a question about its price', answers: reply([{ ask: 'unitPrice', items: [item] }]) },
      { how: 'a wish to talk with the cashier', answers: proposing(callCashier('talk')) },
    ])(
      '[T04] [T06] is not read back as an addition and sends nothing without a yes or a 1, when the model makes of it $how',
      async ({ answers }) => {
        const call = await askedWhich();
        const heard = await call.say(words, answers);
        expect(heard).not.toEqual([]);
        expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
        await expectNothingSentWithoutAYes(call);
      },
    );

    it('[T04] is read back only when the built-in mock provider proposes the addition, and with no other item or number', async () => {
      const call = await askedWhich();
      let proposesIt = false;
      const byTheMock: ModelReply = (context) => {
        const step = BY_THE_MOCK.answers(context);
        proposesIt = 'intent' in step && JSON.stringify(step.intent).includes('"addDraft"');
        return step;
      };
      const heard = (await call.say(words, byTheMock)).join(' ');
      expect(heard).not.toBe('');
      if (proposesIt) expect(heard).toMatch(additionQuestion(item, quantity));
      else expect(heard).not.toMatch(READS_AN_ADDITION);
      expect(call.done().sent).toBe(0);
    });
  });

  // The built-in mock provider is told which items the question offered. It proposes the addition for
  // words that ask for it themselves, and for an answer that does nothing but name one of those items.
  it.each([
    "I'll take the filter one.",
    'Add the filter coffee.',
    'I want the filter coffee.',
    'The filter one.',
    'Filter coffee.',
    'Yes, the filter one.',
  ])(
    '[T04] "%s" is read back as one and sent by the yes, when the built-in mock provider reads it',
    async (words) => {
      const call = await askedWhich();
      const heard = await call.say(words, BY_THE_MOCK.answers);
      await expectReadBackAndSent(call, heard, 'filter', 1);
    },
  );

  /** Each says more than the name of the item and asks for nothing by itself. */
  const WITH_MORE = [
    'The filter one, I think.',
    'Filter coffee for me.',
    'Two of the filter one for me.',
  ];

  it.each(WITH_MORE)(
    '[T04] [T06] "%s" is asked for again, and a 1 or a yes after it sends nothing, when the built-in mock provider reads it',
    async (words) => {
      const call = await askedWhich();
      await expectAskedAgain(call, await call.say(words, BY_THE_MOCK.answers));
    },
  );

  it.each(WITH_MORE)(
    '[T04] "%s" leaves the question open, when the built-in mock provider reads it',
    async (words) => {
      const call = await askedWhich();
      await call.say(words, BY_THE_MOCK.answers);
      expectNothingDrafted(call);
      await expectQuestionKept(call);
    },
  );

  it.each([
    { words: 'two of the filter one', number: 1 },
    { words: 'the two hundred gram filter coffee', number: 2 },
    { words: 'filter coffee, two of them', number: 1 },
  ])(
    '[T04] "$words" is never read back as $number, also when the model proposes that number',
    async ({ words, number }) => {
      const call = await askedWhich();
      const heard = (await call.say(words, proposing(add('filter', number)))).join(' ');
      expect(heard).not.toBe('');
      expect(heard).not.toMatch(
        number === 1 ? /to add one packet/ : /to add (?:two|two hundred) packets/,
      );
      expect(call.done().sent).toBe(0);
    },
  );
});

describe('[T04] only a request to add that very item makes an addition of the answer', () => {
  const BARE = ['The filter one.', 'Filter coffee.'];
  const WITH_A_VERB = [
    'I want the filter coffee.',
    'Add the filter one.',
    "I'll take the filter one.",
    'Give me two filter coffees.',
    'I need to think about the filter coffee.',
  ];
  const quantityOf = (words: string): number => (/\btwo\b/.test(words) ? 2 : 1);

  const ONE_MORE_TEA = { do: 'changeQuantity', items: ['tea'], number: 1 } as const;
  const TWO_TEAS = { do: 'setQuantity', items: ['tea'], number: 2 } as const;
  const WITHOUT_TEA = { do: 'remove', items: ['tea'] } as const;

  const OF_THE_COFFEE: readonly Put[] = [
    {
      how: 'a quantity of one filter coffee',
      answers: proposing({ do: 'setQuantity', items: ['filter'], number: 1 }),
    },
    {
      how: 'a quantity of two filter coffees',
      answers: proposing({ do: 'setQuantity', items: ['filter'], number: 2 }),
    },
    {
      how: 'one more of the filter coffee',
      answers: proposing({ do: 'changeQuantity', items: ['filter'], number: 1 }),
    },
  ];
  const OF_ANOTHER_ITEM: readonly Put[] = [
    { how: 'one more tea', answers: proposing(ONE_MORE_TEA) },
    { how: 'a quantity of two teas', answers: proposing(TWO_TEAS) },
    { how: 'an addition of the instant coffee', answers: proposing(add('coffee', 1)) },
    { how: 'a removal of the tea', answers: proposing(WITHOUT_TEA) },
  ];
  const THE_BAG: Put = { how: 'a request for a bag', answers: proposing(callCashier('bag')) };
  const THE_TOTAL: Put = {
    how: 'a question about the total',
    answers: reply([{ ask: 'total' }]),
  };
  const besideEach = (puts: readonly Put[]): readonly Put[] =>
    CLARIFICATIONS.flatMap((lacks) =>
      puts.map((put) => ({
        how: `${lacks.how} beside ${put.how}`,
        answers: together(lacks.answers, put.answers),
      })),
    );
  /** No form here holds an addition of the filter coffee. */
  const WITHOUT_THE_ADDITION = [
    ...OF_THE_COFFEE,
    ...OF_ANOTHER_ITEM,
    ...besideEach([...OF_ANOTHER_ITEM, THE_BAG, THE_TOTAL]),
  ];

  /** Each of the words with each of the replies. */
  const each = (sentences: readonly string[], puts: readonly Put[]) =>
    sentences.flatMap((words) => puts.map(({ how, answers }) => [words, how, answers] as const));

  // That a bare answer is asked for again when the reply finds no request in it is tested above.
  const CASES = [
    ...each([...BARE, ...WITH_A_VERB], WITHOUT_THE_ADDITION),
    ...each(WITH_A_VERB, NO_REQUEST_FOUND),
  ];

  const askedWithTea = () => askedWhich('staffed', ['tea', 'bread']);

  // A question alone is answered first, with a fact of the bill.
  it.each([...CASES, ...each([...BARE, ...WITH_A_VERB], [THE_TOTAL])])(
    '[T04] [T06] "%s" is not read back as an addition, drafts nothing, and no yes or 1 after it sends anything, when the model makes of it %s',
    async (words, _how, answers) => {
      const call = await askedWithTea();
      const heard = await call.say(words, answers);
      expect(heard).not.toEqual([]);
      expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
      expectNothingDrafted(call);
      await call.press('1');
      await call.say('Yes.', UNSUPPORTED);
      expectNothingDrafted(call);
    },
  );

  // A request for help without an item cannot be checked against the words. The caller decides.
  it.each([...BARE, ...WITH_A_VERB])(
    '[T04] [T06] "%s" is not read back as an addition, and only the bag can be read back, when the model makes of it a request for a bag',
    async (words) => {
      const call = await askedWithTea();
      const heard = await call.say(words, THE_BAG.answers);
      expect(heard).not.toEqual([]);
      expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
      for (const line of heard.filter((said) => said.includes('Ask the cashier')))
        expect(line).toMatch(/^Ask the cashier\b.*\bbag\b/);
    },
  );

  it.each([...BARE, ...WITH_A_VERB])(
    '[T04] [T06] "%s" sends nothing without a yes or a 1, when the model makes of it a request for a bag',
    async (words) => {
      const call = await askedWithTea();
      const heard = await call.say(words, THE_BAG.answers);
      expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
      await expectNothingSentWithoutAYes(call);
    },
  );

  // The words hold none of what the reply holds, so the caller is asked to say them again.
  it.each(CASES)(
    '[T04] "%s" gets the recovery prompt and leaves the question open, when the model makes of it %s',
    async (words, _how, answers) => {
      const call = await askedWithTea();
      expect(await call.say(words, answers)).toEqual([SAY_AGAIN]);
      await expectQuestionKept(call);
    },
  );

  it.each(
    [...BARE, ...WITH_A_VERB].flatMap((words) => {
      const addition = proposing(add('filter', quantityOf(words)));
      return each(
        [words],
        [
          { how: 'the addition alone', answers: addition },
          ...besideEach([{ how: 'the addition', answers: addition }]),
        ],
      );
    }),
  )(
    '[T04] "%s" is read back as the number said and sent by the yes, when the reply holds %s',
    async (words, _how, answers) => {
      const call = await askedWithTea();
      const heard = await call.say(words, answers);
      expect(heard.at(-1)).toMatch(additionQuestion('filter', quantityOf(words)));
      expect(draftsOf(call)).toBe(1);
      await heardOut(call);
      expect(call.done().sent, 'sent before the yes').toBe(0);
      await call.say('Yes.');
      expect(call.h.fakes.requests.sent()).toMatchObject([
        { kind: 'addItem', quantity: quantityOf(words) },
      ]);
    },
  );

  const THE_TEA_TOO = [
    'I want the filter coffee and one more tea.',
    'Add the filter one and one more tea.',
    'I need to think about the filter coffee, and one more tea.',
  ];
  const ABOUT_THE_TEA: readonly Put[] = [
    { how: 'one more tea', answers: proposing(ONE_MORE_TEA) },
    { how: 'a quantity of two teas', answers: proposing(TWO_TEAS) },
    { how: 'an addition of one tea', answers: proposing(add('tea', 1)) },
    { how: 'a removal of the tea', answers: proposing(WITHOUT_TEA) },
  ];

  it.each(each(THE_TEA_TOO, [...ABOUT_THE_TEA, ...besideEach(ABOUT_THE_TEA)]))(
    '[T04] [T06] "%s" is never an addition of the coffee, and only a request about the tea can be read back, when the model makes of it %s',
    async (words, _how, answers) => {
      const call = await askedWithTea();
      const heard = await call.say(words, answers);
      expect(heard).not.toEqual([]);
      expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
      for (const line of heard.filter((said) => said.includes('Ask the cashier')))
        expect(line).toMatch(/^Tea, /);
      expect(call.done().sent).toBe(0);
    },
  );
});

describe('[T04] with no question before it, words that ask for the item are not enough either', () => {
  it.each([
    { how: 'a clarify for an item', answers: intent({ kind: 'clarify', change: 'item' }) },
    {
      how: 'a quantity of one filter coffee',
      answers: proposing({ do: 'setQuantity', items: ['filter'], number: 1 }),
    },
  ] satisfies readonly Put[])(
    '[T04] [T06] "I want the filter coffee." is asked for again, and a 1 or a yes after it sends nothing, when the model makes of it $how',
    async ({ answers }) => {
      const call = await callOn('empty');
      await expectAskedAgain(call, await call.say('I want the filter coffee.', answers));
    },
  );

  it('[T04] "I want the filter coffee." is read back as one and sent by the yes, when the model proposes the addition', async () => {
    const call = await callOn('empty');
    const heard = await call.say('I want the filter coffee.', proposing(add('filter', 1)));
    await expectReadBackAndSent(call, heard, 'filter', 1);
  });
});

describe('[T04] with any other word in it the reply of the model decides', () => {
  const OTHER_WORDS = [
    "I'll take the filter one",
    'give me the filter one',
    'yes, the filter one',
    'okay, the filter one',
    'the filter one for me',
  ];

  it.each(OTHER_WORDS)(
    '[T04] "%s" is read back and sent by the yes, when the model proposes the addition',
    async (words) => {
      const call = await askedWhich();
      const heard = await call.say(words, proposing(add('filter')));
      await expectReadBackAndSent(call, heard, 'filter', 1);
    },
  );

  it.each(
    OTHER_WORDS.flatMap((words) =>
      [...NO_REQUEST_FOUND, ...NO_REPLY].map((put) => ({ words, ...put })),
    ),
  )(
    '[T04] "$words" drafts nothing and the caller is asked again, when the model gives $how',
    async ({ words, answers }) => {
      const call = await askedWhich();
      await expectAskedAgain(call, await call.say(words, answers));
    },
  );

  // No number from one to ninety-nine, two numbers, both of the two, and a size that both have.
  it.each(
    [
      'zero filter coffee',
      'a hundred filter coffees',
      'two or three filter coffees',
      'filter coffee and instant coffee',
      'the two hundred gram one',
    ].flatMap((words) => NOT_UNDERSTOOD_AT_ALL.map((put) => ({ words, ...put }))),
  )(
    '[T04] "$words" adds nothing by itself, when the model gives $how',
    async ({ words, answers }) => {
      const call = await askedWhich();
      expect(await call.say(words, answers)).not.toEqual([]);
      expectNothingDrafted(call);
    },
  );
});

describe('[T04] another request in the same words goes first', () => {
  const talk = callCashier('talk');
  const bag = callCashier('bag');
  const REMOVE_TEA = { do: 'remove', items: ['tea'] } as const satisfies Proposed;

  it.each(
    [
      { words: 'filter coffee and call the manager', topic: talk, asks: /\btalk\b/ },
      { words: 'filter coffee and a bag', topic: bag, asks: /\bbag\b/ },
    ].flatMap(({ topic, ...about }) => [
      { ...about, how: 'that request alone', requests: [topic] },
      { ...about, how: 'the addition and that request', requests: [add('filter'), topic] },
      { ...about, how: 'that request and the addition', requests: [topic, add('filter')] },
    ]),
  )(
    '[T04] "$words": the request for the cashier is read back and the coffee is named as left, when the reply holds $how',
    async ({ words, asks, requests }) => {
      const call = await askedWhich();
      const heard = await call.say(words, proposing(...requests));
      expect(heard, 'what is left, and the question last').toHaveLength(2);
      const [left = '', question = ''] = heard;
      expect(LEFT.exec(left)?.[1], left).toBe('adding filter coffee');
      expect(question).toMatch(/^Ask the cashier\b/);
      expect(question).toMatch(asks);
      expect(question.endsWith(HOW_TO_ANSWER), question).toBe(true);
      expect(question).not.toMatch(READS_AN_ADDITION);
      expect(draftsOf(call)).toBe(1);
      await heardOut(call);
      await call.say('Yes.');
      expect(call.h.fakes.requests.sent(), 'the coffee is not sent with it').toMatchObject([
        { kind: 'topic' },
      ]);
    },
  );

  it.each([
    { how: 'the removal alone', requests: [REMOVE_TEA] },
    { how: 'the addition and the removal', requests: [add('filter'), REMOVE_TEA] },
    { how: 'the removal and the addition', requests: [REMOVE_TEA, add('filter')] },
  ])(
    '[T04] "filter coffee and remove the tea": the removal is read back and the coffee is named as left, when the reply holds $how',
    async ({ requests }) => {
      const call = await askedWhich('staffed', ['tea']);
      const heard = await call.say('filter coffee and remove the tea', proposing(...requests));
      expect(heard).toEqual([
        expect.stringMatching(LEFT),
        readbackOf({ tea: { quantity: 1, off: 0 } }, REMOVE_TEA),
      ]);
      expect(LEFT.exec(heard[0] ?? '')?.[1]).toBe('adding filter coffee');
      expect(draftsOf(call)).toBe(1);
    },
  );
});

describe('[T04] words for more than one that give no number', () => {
  it.each(
    [
      'a couple of the filter one',
      'a few filter coffees',
      'several of the filter one',
      'filter coffee twice',
    ].flatMap((words) =>
      [
        ...[0, 1, 2, 3].map((number) => ({
          how: `an addition with the number ${String(number)}`,
          answers: proposing(add('filter', number)),
        })),
        ...NOT_UNDERSTOOD_AT_ALL,
      ].map((put) => ({ words, ...put })),
    ),
  )(
    '[T04] "$words" as the answer is not read back, as one or as any other number, when the model makes of it $how',
    async ({ words, answers }) => {
      const call = await askedWhich();
      const heard = await call.say(words, answers);
      expect(heard).not.toEqual([]);
      expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
      expectNothingDrafted(call);
    },
  );
});

describe('[T04] an answer written with other marks than a sentence has', () => {
  const ODD = [
    '-2 filter coffee.',
    '50% filter coffee.',
    'filter coffee #2',
    'filter coffee x2',
    'filter coffee (two)',
    '$2 filter coffee',
    'filter coffee 1/2',
    'The filter one?',
    'Filter coffee?',
    'Filter .5',
  ];

  it.each(ODD.flatMap((words) => NO_REQUEST_FOUND.map((put) => ({ words, ...put }))))(
    '[T04] "$words" drafts nothing and the caller is asked again, when the model gives $how',
    async ({ words, answers }) => {
      const call = await askedWhich();
      await expectAskedAgain(call, await call.say(words, answers));
    },
  );

  it.each([0, 1])(
    '[T04] "Filter .5" is never read back as five, when the model proposes the addition with the number %i',
    async (number) => {
      const call = await askedWhich();
      const heard = await call.say('Filter .5', proposing(add('filter', number)));
      expect(heard).not.toEqual([]);
      expect(heard.join(' ')).not.toMatch(/to add five\b/);
      await expectNothingSentWithoutAYes(call);
    },
  );

  it('[T04] "2 filter coffees." with a plain digit is read back as two, when the model proposes it', async () => {
    const call = await askedWhich();
    const heard = await call.say('2 filter coffees.', proposing(add('filter', 2)));
    await expectReadBackAndSent(call, heard, 'filter', 2);
  });
});

describe('[T04] an answer with "of", or with a plain digit, is no addition without a proposal', () => {
  it.each(
    [
      'Filter of coffee.',
      'Two hundred grams of filter coffee.',
      'Two packets of filter coffee.',
      'Filter coffee, two of them.',
      '2 filter coffees.',
    ].flatMap((words) => NO_REQUEST_FOUND.map((put) => ({ words, ...put }))),
  )(
    '[T04] "$words" drafts nothing and the caller is asked again, when the model gives $how',
    async ({ words, answers }) => {
      const call = await askedWhich();
      await expectAskedAgain(call, await call.say(words, answers));
    },
  );
});

describe('[T04] the question is kept when the model finds no request in the answer', () => {
  const NOT_PLAIN = [
    'Yes, the filter one.',
    'Okay filter.',
    "I'll take the filter one.",
    'Filter coffee and a bag.',
  ];

  it.each(NOT_PLAIN)(
    '[T04] "%s" gets the recovery prompt, and no word of what is on the bill',
    async (words) => {
      const call = await askedWhich();
      expect(await call.say(words, UNSUPPORTED)).toEqual([SAY_AGAIN]);
      expectNothingDrafted(call);
    },
  );

  it.each(NOT_PLAIN.flatMap((words) => NO_REQUEST_FOUND.map((put) => ({ words, ...put }))))(
    '[T04] after "$words", for which the model gives $how, "The filter one." is read back and sent by the yes, when the model proposes it',
    async ({ words, answers }) => {
      const call = await askedWhich();
      expect(await call.say(words, answers)).toEqual([SAY_AGAIN]);
      expectNothingDrafted(call);
      await expectQuestionKept(call);
    },
  );
});

describe('[T04] a denial without its apostrophe is a denial', () => {
  const DENIALS = [
    'I dont want the filter one.',
    'I cannot take the filter one.',
    'I cant have filter coffee.',
    "I can't have filter coffee.",
    'I wont take the filter one.',
    'The filter one isnt for me.',
    'The filter one doesnt suit me.',
    'I didnt ask for filter coffee.',
    'I wouldnt take the filter one.',
    'You shouldnt add the filter one.',
    'I couldnt drink filter coffee.',
  ];
  const ADDITIONS: readonly Put[] = [0, 1].map((number) => ({
    how: `an addition of it with the number ${String(number)}`,
    answers: proposing(add('filter', number)),
  }));

  it.each(DENIALS.flatMap((words) => ADDITIONS.map((put) => ({ words, ...put }))))(
    '[T04] [T06] "$words" is no addition and a 1 or a yes sends nothing, when the model makes of it $how',
    async ({ words, answers }) => {
      const call = await askedWhich();
      const heard = await call.say(words, answers);
      expect(heard).not.toEqual([]);
      expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
      expectNothingDrafted(call);
      await call.press('1');
      await call.say('Yes.', UNSUPPORTED);
      expectNothingDrafted(call);
    },
  );
});

describe('[T04] the test itself', () => {
  it('[T04] the line that asks which coffee is one that takes up nothing', () => {
    const line = 'Which coffee do you mean: instant coffee or filter coffee?';
    expect(line).toMatch(WHICH_COFFEE);
    expect(TAKES_UP_NOTHING.some((known) => known.test(line))).toBe(true);
  });

  it('[T04] "The filter one." with no question before it is no request, also when the model proposes the addition', async () => {
    const call = await callOn('empty');
    await expectAskedAgain(call, await call.say('The filter one.', proposing(add('filter', 1))));
  });
});
