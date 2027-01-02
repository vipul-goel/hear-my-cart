import type { RequestTopic } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  HOW_TO_ANSWER,
  MODES,
  UNSUPPORTED,
  expectReading,
  expectSentAlone,
  heardOut,
  readbackOf,
} from './call-open-support.js';
import {
  WHICH_COFFEE,
  callCashier,
  draftsOf,
  expectNothingDrafted,
} from './more-requests-open-support.js';
import { BILLS, proposing, reply, type ItemName, type Proposed } from './open-support.js';
import {
  COUNT_OF,
  EVERY_GIVEN,
  NO_DATA_LINE,
  asTopic,
  callAfter,
  expectNothingComesOfAYes,
  expectOutcome,
  helpQuestion,
  inWords,
  type Given,
  type OnSample,
  type Outcome,
} from './question-as-topic-support.js';

/*
 * The reply of the model is the topic "a question about an item", and the words are all sorts of things
 * (docs/TEST_PLAN.md, T04 and T06; docs/FEATURES.md, F02 criteria 6 and 23, F04 and section 6.5). A
 * plain question is answered, or told that there is no answer, with the offer to ask the cashier. Only
 * words that want somebody to be asked are read back as such a request, and none of those is lost.
 */

/** What is said, what the call spoke of last, and what has to come of it for each item given. */
interface Row {
  readonly words: string;
  readonly before: OnSample | null;
  readonly outcome: (given: Given) => Outcome;
}

const isOnSample = (given: Given): given is OnSample => given in COUNT_OF;

/** How many there are of this item, or why so many: its count, and only when the reply gives it. */
const counted =
  (item: OnSample, before: OnSample | null = null, named: ItemName | null = item) =>
  (words: string): Row => ({
    words,
    before,
    outcome: (given) => (given === item ? { is: 'count', of: item } : { is: 'which', named }),
  });

/** Any other question about this item: the offer is about it only when the reply gives it. */
const unanswered =
  (item: OnSample | null, before: OnSample | null = null) =>
  (words: string): Row => ({
    words,
    before,
    outcome: (given) => ({ is: 'offer', about: given === item ? item : null }),
  });

/**
 * Words that want the cashier, and name this item: read back, or asked for again when the reply gives
 * an item that the words do not name. "Coffee" names the filter coffee too, which is not on the bill.
 */
const wanted =
  (item: OnSample) =>
  (words: string): Row => ({
    words,
    before: null,
    outcome: (given) => {
      if (given === item) return { is: 'readback', about: item };
      const fits = given === 'none' || (item === 'coffee' && given === 'filter');
      return fits ? { is: 'readback', about: null } : { is: 'again' };
    },
  });

/** The same, where the words only point at the item spoken of, or at none. */
const wantedPointing =
  (item: OnSample | null, before: OnSample | null) =>
  (words: string): Row => ({
    words,
    before,
    outcome: (given) => ({ is: 'readback', about: given === item ? item : null }),
  });

const always =
  (outcome: Outcome) =>
  (words: string): Row => ({ words, before: null, outcome: () => outcome });

const HOW_MANY: readonly Row[] = [
  ...[
    'Why are there two coffees?',
    'How many coffees?',
    'why are there two coffees',
    'how many coffees are there',
    'Why does it say two packets of coffee?',
    'How come there are two coffees?',
    'Why so many coffees?',
    'Sorry, why are there two coffees?',
    'Hello, how many coffees are there, please?',
  ].map(counted('coffee')),
  ...['How many boxes of tea are there?', 'Why is there only one tea?'].map(counted('tea')),
  counted('bread')('How many loaves of bread?'),
  // The words name no item: it is the one that was spoken of before.
  ...['Why two?', 'why two', 'How many?', 'How come there are two?', 'Why so many?'].map(
    counted('coffee', 'coffee', null),
  ),
  // No name here either, but only the coffee comes in packets, so the question back may offer it.
  counted('coffee', 'coffee')('Why does it say two packets?'),
  // Another item than the one spoken of before is named.
  counted('coffee', 'tea')('Why are there two coffees?'),
];

const WITHOUT_ANSWER: readonly Row[] = [
  ...[
    'Is the tea strong?',
    'is the tea strong',
    'Why is the tea so expensive?',
    'When does the tea expire?',
    'How many grams are in the tea?',
    // Said to the call itself, and not a wish to have somebody told.
    'Can you tell me if the tea is strong?',
    'The tea, is it strong?',
    'Please, is the tea strong?',
    'Hello, is the tea strong?',
  ].map(unanswered('tea')),
  unanswered('bread')('How many days does the bread last?'),
  unanswered('rice')('Is the rice the long grain kind?'),
  // The words only point at an item: the one spoken of before.
  ...['Is it strong?', 'When does this expire?'].map(unanswered('tea', 'tea')),
  // It was the bread that was spoken of before, and the words name the tea.
  unanswered('tea', 'bread')('Is the tea strong?'),
  // Two items on the bill are asked about: the offer is about none.
  unanswered(null)('Is the tea older than the bread?'),
];

const WANTS_THE_CASHIER: readonly Row[] = [
  ...[
    'Ask the cashier whether the tea is strong.',
    'Is the tea strong, ask him.',
    'Is the tea strong? Ask the cashier.',
    'Can you ask if the tea is strong?',
    'Can I ask about the tea?',
    'I have a question about the tea.',
    'Can the cashier tell me more about the tea?',
    'Can you ask somebody if the tea is strong?',
    'Could someone check if the tea is strong?',
    'Does anyone there know if the tea is strong?',
    'Can you find out if the tea is strong?',
    'Why is the tea so expensive? Call the manager.',
  ].map(wanted('tea')),
  ...[
    'Can you ask the cashier why there are two coffees?',
    'How many coffees did the cashier scan?',
    'Why did she scan two coffees?',
  ].map(wanted('coffee')),
  wantedPointing('tea', 'tea')('Can you ask him about it?'),
  wantedPointing(null, null)('I want to ask the cashier about one of the items.'),
];

const BESIDE_A_QUESTION: readonly Row[] = [
  ...[
    'Why are there two coffees? I only took one.',
    'There are two coffees, and I only took one.',
  ].map(wanted('coffee')),
  ...[
    'I want to know if the tea is strong.',
    'I do not know if the tea is strong.',
    'Is the tea strong? The last one was weak.',
  ].map(wanted('tea')),
];

const ASKS_FOR_NOTHING: readonly Row[] = [
  ...["Don't ask the cashier about the tea.", 'There is no need to ask about the tea.'].map(
    always({ is: 'noRequest' }),
  ),
];

const cellsOf = (rows: readonly Row[]) =>
  rows.flatMap((row) =>
    EVERY_GIVEN.map((given) => {
      const outcome = row.outcome(given);
      const after = row.before === null ? '' : ` after the ${row.before} was spoken of`;
      return { ...row, given, outcome, after, comes: inWords(outcome) };
    }),
  );

const hear = async ({ words, before }: Pick<Row, 'words' | 'before'>, given: Given) => {
  const call = await callAfter(before);
  return { call, heard: await call.say(words, asTopic(given)) };
};

describe('[T04] a question of how many, or why so many, that the reply takes for a topic', () => {
  it.each(cellsOf(HOW_MANY))(
    '[T04] [F04] "$words"$after, with the item $given in the reply: $comes, and a yes sends nothing',
    async ({ given, outcome, ...row }) => {
      const { call, heard } = await hear(row, given);
      await expectOutcome(call, heard, outcome);
    },
  );

  it('[T04] "Why two?" with nothing spoken of before is no count of anything: the call asks which item', async () => {
    for (const given of EVERY_GIVEN) {
      const call = await callAfter(null);
      const heard = await call.say('Why two?', asTopic(given));
      await expectOutcome(call, heard, { is: 'which', named: null });
    }
  });

  it.each(MODES)(
    '[T04] [F04] on a %s call the answer is the one that the same words get as a question of how many',
    async (mode) => {
      for (const words of ['Why are there two coffees?', 'How many coffees?']) {
        const plain = await callAfter(null, 'sample', mode);
        const asked = await plain.say(words, reply([{ ask: 'quantity', items: ['coffee'] }]));
        const call = await callAfter(null, 'sample', mode);
        expect(await call.say(words, asTopic('coffee'))).toEqual(asked);
        expect(asked).toEqual([COUNT_OF.coffee]);
        expectNothingDrafted(call);
      }
    },
  );

  it.each(['coffee', 'filter'] as const)(
    '[T04] "Why are there two coffees?" with both coffees on the bill and the %s in the reply: the call asks which coffee',
    async (given) => {
      const call = await callAfter(null, 'bothCoffees');
      const heard = await call.say('Why are there two coffees?', asTopic(given));
      expect(heard).toEqual([expect.stringMatching(WHICH_COFFEE)]);
      await expectNothingComesOfAYes(call);
    },
  );

  it('[T04] "The instant one." answers that question: its count, and nothing is drafted', async () => {
    const call = await callAfter(null, 'bothCoffees');
    await call.say('Why are there two coffees?', asTopic('coffee'));
    const heard = await call.say(
      'The instant one.',
      reply([{ ask: 'quantity', items: ['coffee'] }]),
    );
    expect(heard).toEqual([COUNT_OF.coffee]);
    await expectNothingComesOfAYes(call);
  });
});

describe('[T06] any other plain question that the reply takes for a topic', () => {
  it.each(cellsOf(WITHOUT_ANSWER))(
    '[T06] [F04] "$words"$after, with the item $given in the reply: $comes, sent only by a yes after it',
    async ({ given, outcome, ...row }) => {
      const { call, heard } = await hear(row, given);
      await expectOutcome(call, heard, outcome);
    },
  );

  it.each(['sample', 'bothCoffees'] as const)(
    '[T04] [F04] on the bill %s it gets what the same words get as a question without an answer',
    async (bill) => {
      const rows = [...WITHOUT_ANSWER, unanswered('coffee')('Is the coffee strong?')];
      const wrong: string[] = [];
      for (const { words, before } of rows) {
        for (const given of EVERY_GIVEN) {
          const items = given === 'none' ? {} : { items: [given] };
          const plain = await callAfter(before, bill);
          const asked = await plain.say(words, reply([{ ask: 'noData', ...items }]));
          const call = await callAfter(before, bill);
          const heard = await call.say(words, asTopic(given));
          if (heard.join('|') !== asked.join('|')) {
            wrong.push(`${words} (${given}): ${heard.join('|')}, and not ${asked.join('|')}`);
          }
        }
      }
      expect(wrong).toEqual([]);
    },
  );

  it('[T06] 10 seconds of silence end the offer, and a 1 and a yes after that send nothing', async () => {
    const call = await callAfter(null);
    await call.say('Is the tea strong?', asTopic('tea'));
    await heardOut(call);
    await call.h.settle(11_000);
    expect(call.h.fresh()).toContain('All right, nothing was sent.');
    await call.press('1');
    await call.say('Yes.', UNSUPPORTED);
    expect(call.h.fakes.requests.sent()).toEqual([]);
  });
});

describe('[T04] [T06] no wish for the cashier is lost', () => {
  it.each(cellsOf(WANTS_THE_CASHIER))(
    '[T06] [F04] "$words"$after, with the item $given in the reply: $comes',
    async ({ given, outcome, ...row }) => {
      const { call, heard } = await hear(row, given);
      await expectOutcome(call, heard, outcome);
    },
  );

  it.each(cellsOf(BESIDE_A_QUESTION))(
    '[T04] [F04] "$words" tells something too, with the item $given in the reply: $comes',
    async ({ given, outcome, ...row }) => {
      const { call, heard } = await hear(row, given);
      await expectOutcome(call, heard, outcome);
    },
  );
});

describe('[T04] words that ask for nothing lead to no topic', () => {
  it.each(['Remove the tea.', 'Check the price of the tea.', 'Make the tea two.'])(
    '[T04] [F04] "%s" is a request and no question: no count and no offer, no other item is named, and nothing is sent without a yes',
    async (words) => {
      for (const given of EVERY_GIVEN) {
        const { call, heard } = await hear({ words, before: null }, given);
        expect(heard, given).toHaveLength(1);
        const [line = ''] = heard;
        expect(line, given).not.toMatch(/on the register|don't have that information/);
        expect(line, given).not.toMatch(/\b(?:coffee|rice|bread)\b/i);
        await call.h.settle(10_000);
        expect(call.h.fakes.requests.sent(), given).toEqual([]);
      }
    },
  );

  it.each(cellsOf(ASKS_FOR_NOTHING))(
    '[T04] [F04] "$words", with the item $given in the reply: $comes',
    async ({ given, outcome, ...row }) => {
      const { call, heard } = await hear(row, given);
      await expectOutcome(call, heard, outcome);
    },
  );

  it.each(['yes please', 'send it', 'approve my request', 'i confirm, go ahead'])(
    '[T04] [F04] "%s" only confirms: nothing is read back, whatever item the reply gives',
    async (words) => {
      for (const given of EVERY_GIVEN) {
        const call = await callAfter(null);
        const heard = await call.say(words, asTopic(given));
        expect(heard.join(' '), given).not.toMatch(/Ask the cashier/);
        await expectNothingComesOfAYes(call);
      }
    },
  );

  it.each([
    ['was cut', `Why are there two coffees? ${'Is it so, and is it so, '.repeat(12)}?`],
    // So many number words in a row are taken out before anything else sees them.
    ['was taken out', 'Why is the tea one hundred sixty rupees?'],
  ])('[T04] [F04] a question of which a part %s is not used', async (_how, words) => {
    for (const given of EVERY_GIVEN) {
      const call = await callAfter(null);
      expect(await call.say(words, asTopic(given)), given).toEqual([
        'I could not use all of what you said. Please say it again in fewer words.',
      ]);
      await expectNothingComesOfAYes(call);
    }
  });
});

describe('[T04] what holds for every plain question and every reply', () => {
  const PLAIN = [...HOW_MANY, ...WITHOUT_ANSWER];

  it('[T04] [F04] nothing is read back as a request, but for the offer after the line that the call does not know', async () => {
    const wrong: string[] = [];
    for (const row of PLAIN) {
      for (const given of EVERY_GIVEN) {
        const { heard } = await hear(row, given);
        for (const line of heard) {
          if (line.replace(/^I don't have that information\. Ask the cashier /, '') !== line) {
            continue;
          }
          if (/Ask the cashier|Please say yes/.test(line)) {
            wrong.push(`${row.words} (${given}): ${line}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('[T04] [F04] no line tells anything of another item than the one in the reply', async () => {
    const wrong: string[] = [];
    for (const row of PLAIN) {
      for (const given of EVERY_GIVEN) {
        const { heard } = await hear(row, given);
        const own = isOnSample(given) ? [COUNT_OF[given], helpQuestion(given)] : [];
        for (const line of heard) {
          const others = [
            ...Object.values(COUNT_OF),
            ...(Object.keys(COUNT_OF) as OnSample[]).map(helpQuestion),
          ].filter((other) => line.includes(other) && !own.includes(other));
          const fact = /\bon the register\b|\brupees\b|\bgrams\b/.test(line);
          if (others.length > 0 || (fact && !own.some((entry) => line.includes(entry)))) {
            wrong.push(`${row.words} (${given}): ${line}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('[T06] a plain question taken for a topic while a request is under way', () => {
  const TEA: Proposed = { do: 'remove', items: ['tea'] };
  const reading = readbackOf(BILLS.sample, TEA);
  const CASES = [
    [
      'Why are there two coffees?',
      'coffee',
      /^Instant coffee\. Two packets are on the register\.$/,
    ],
    ['Is the bread soft?', 'bread', /^I don't have that information\.(?!.*\?)/],
  ] as const;

  it.each(CASES)(
    '[T06] [F04] "%s" while the removal of the tea waits: the answer, the same question again, and a yes sends the removal alone',
    async (words, given, answer) => {
      const call = await callAfter(null);
      expect(await call.say('Remove the tea.', proposing(TEA))).toEqual([reading]);
      await heardOut(call);
      const heard = await call.say(words, asTopic(given));
      expect(heard).toEqual([expect.stringMatching(answer), reading]);
      expectReading(call, reading);
      expect(draftsOf(call)).toBe(1);
      await heardOut(call);
      await call.say('Yes.');
      expectSentAlone(call, BILLS.sample, TEA);
    },
  );

  it.each(CASES)(
    '[T06] [F04] "%s" while the removal of the tea is open: an answer, and no offer',
    async (words, given, answer) => {
      const call = await callAfter(null);
      await call.say('Remove the tea.', proposing(TEA));
      await heardOut(call);
      await call.say('Yes.');
      await call.h.settle(3_000);
      const heard = await call.say(words, asTopic(given));
      expect(heard).toEqual([expect.stringMatching(answer)]);
      if (heard[0]?.startsWith(NO_DATA_LINE) === true) {
        expect(heard).toEqual([`${NO_DATA_LINE} Your request is still open.`]);
      }
      expectSentAlone(call, BILLS.sample, TEA);
      expect(draftsOf(call)).toBe(1);
    },
  );
});

describe('[T04] the other eight topics, asked as a question', () => {
  const OTHERS: readonly {
    readonly words: string;
    readonly topic: Exclude<RequestTopic, 'itemQuestion'>;
    readonly names: RegExp;
    readonly item?: OnSample;
  }[] = [
    { words: 'Do you take cards?', topic: 'payment', names: /\bpay/i },
    { words: 'Do you have oat milk?', topic: 'itemNotInStore', names: /\bitem\b.*\bnot\b/i },
    { words: 'Can I get a bag?', topic: 'bag', names: /\bbag\b/i },
    {
      words: 'Is there another box of tea, this one is torn?',
      topic: 'itemReplacement',
      names: /\btea\b/i,
      item: 'tea',
    },
    { words: 'Will they pack it for me?', topic: 'packingHelp', names: /\b(?:pack|carry)/i },
    { words: 'Can I have a printed receipt?', topic: 'receipt', names: /\breceipt\b/i },
    { words: 'Can you wait a minute?', topic: 'wait', names: /\bwait\b/i },
    { words: 'Is the store open tomorrow?', topic: 'talk', names: /\b(?:talk|speak)\b/i },
  ];

  it.each(OTHERS)(
    '[T04] [F04] "$words" is read back as the topic $topic, and one yes sends it',
    async ({ words, topic, names, item }) => {
      const call = await callAfter(null);
      const heard = await call.say(words, proposing(callCashier(topic, item)));
      expect(heard).toHaveLength(1);
      const [question = ''] = heard;
      expect(question).toMatch(/^Ask the cashier\b/);
      expect(question.endsWith(`?${HOW_TO_ANSWER}`), question).toBe(true);
      expect(question).toMatch(names);
      await heardOut(call);
      expect(call.h.fakes.requests.sent(), 'sent before the yes').toEqual([]);
      await call.say('Yes.');
      expect(call.h.fakes.requests.sent()).toMatchObject([{ kind: 'topic', topic }]);
    },
  );
});
