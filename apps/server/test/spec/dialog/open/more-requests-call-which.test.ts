import { describe, expect, it } from 'vitest';

import {
  MODES,
  NOT_UNDERSTOOD,
  UNSUPPORTED,
  callOn,
  heardOut,
  readbackOf,
} from './call-open-support.js';
import {
  NONSENSE,
  WHICH_COFFEE,
  add,
  additionQuestion,
  askedWhich,
  draftsOf,
  expectAskedAgain,
  expectNothingDrafted,
  expectReadBackAndSent,
  intent,
  lacksCount,
  scan,
  type Put,
} from './more-requests-open-support.js';
import { proposing, reply, type Bill, type ItemName } from './open-support.js';

/*
 * The answer to "Which coffee do you mean: instant coffee or filter coffee?" after "add a coffee" with
 * no coffee on the bill (docs/TEST_PLAN.md, T04; docs/FEATURES.md, F04). A follow-up that names one of
 * the two completes the addition when the model proposes it, one unit when no number is said, and it is
 * read back. A no drafts nothing, and so does an answer in which the model finds no request. The words
 * can rule a reply out but never let through what the caller did not say.
 */

const READS_AN_ADDITION = /Ask the cashier to add/;

/** The replies that propose the addition of an item for an answer with no number. */
const proposalsOf = (item: ItemName): readonly Put[] => [
  { how: 'an addition of it with no number', answers: proposing(add(item)) },
  { how: 'an addition of one of it', answers: proposing(add(item, 1)) },
];
/** The replies that find no request in an answer that names one item. */
const clarifiesFor = (item: ItemName): readonly Put[] => [
  { how: 'a plain clarify', answers: NOT_UNDERSTOOD },
  { how: 'a clarify for an item', answers: intent({ kind: 'clarify', change: 'item' }) },
  { how: 'a clarify for its count', answers: lacksCount(item) },
];
/** The replies that take the answer for a question. */
const questionsAbout = (item: ItemName): readonly Put[] => [
  {
    how: 'a question whether it is on the bill',
    answers: reply([{ ask: 'onBill', items: [item] }]),
  },
  { how: 'a question about its price', answers: reply([{ ask: 'unitPrice', items: [item] }]) },
];

/** The replies that hold no request. */
const NO_REQUEST_IN_IT = [...clarifiesFor('filter'), ...questionsAbout('filter')];
/** Every reply, the one among them that makes an addition of the answer while the question is open. */
const waysToPut = (item: ItemName): readonly Put[] => [
  ...proposalsOf(item),
  ...clarifiesFor(item),
  ...questionsAbout(item),
];

/** One box of tea, and no coffee. */
const ONE_TEA: Bill = { tea: { quantity: 1, off: 0 } };

describe('[T04] the answer names one of the two', () => {
  const ANSWERS: readonly { readonly words: string; readonly item: ItemName }[] = [
    { words: 'the filter one', item: 'filter' },
    { words: 'filter coffee', item: 'filter' },
    { words: 'the instant one', item: 'coffee' },
  ];

  it.each(
    ANSWERS.flatMap((answer) => proposalsOf(answer.item).map((put) => ({ ...answer, ...put }))),
  )(
    '[T04] "$words" is read back as one of it and sent by the yes, when the model makes of it $how',
    async ({ words, item, answers }) => {
      const call = await askedWhich();
      await expectReadBackAndSent(call, await call.say(words, answers), item, 1);
    },
  );

  it.each(
    ANSWERS.flatMap((answer) => clarifiesFor(answer.item).map((put) => ({ ...answer, ...put }))),
  )(
    '[T04] [T06] "$words" is asked for again, and a 1 or a yes after it sends nothing, when the model makes of it $how',
    async ({ words, answers }) => {
      const call = await askedWhich();
      await expectAskedAgain(call, await call.say(words, answers));
    },
  );

  it.each(
    ANSWERS.flatMap((answer) => questionsAbout(answer.item).map((put) => ({ ...answer, ...put }))),
  )(
    '[T04] [T06] "$words" is not read back as an addition and drafts nothing, when the model makes of it $how',
    async ({ words, answers }) => {
      const call = await askedWhich();
      const heard = await call.say(words, answers);
      expect(heard).not.toEqual([]);
      expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
      expectNothingDrafted(call);
      await call.press('1');
      expectNothingDrafted(call);
    },
  );

  it.each(MODES)('[T04] on a %s call the same holds', async (mode) => {
    const call = await askedWhich(mode);
    const heard = await call.say('the filter one', proposing(add('filter')));
    await expectReadBackAndSent(call, heard, 'filter', 1);
  });

  it('[T04] the other coffee than the one named is never read back, and neither is the one named, which was not proposed', async () => {
    const call = await askedWhich();
    const heard = await call.say('the filter one', proposing(add('coffee')));
    expect(heard).not.toEqual([]);
    expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
    expect(call.done().sent).toBe(0);
  });
});

describe('[T04] the answer names one of the two and a number', () => {
  it('[T04] "filter coffee, two of them" is read back as two and sent by the yes, when the model makes of it an addition of two of it', async () => {
    const call = await askedWhich();
    const heard = await call.say('filter coffee, two of them', proposing(add('filter', 2)));
    await expectReadBackAndSent(call, heard, 'filter', 2);
  });

  it.each(NO_REQUEST_IN_IT)(
    '[T04] [T06] "filter coffee, two of them" is not read back as an addition and drafts nothing, when the model makes of it $how',
    async ({ answers }) => {
      const call = await askedWhich();
      const heard = await call.say('filter coffee, two of them', answers);
      expect(heard).not.toEqual([]);
      expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
      expectNothingDrafted(call);
      await call.press('1');
      expectNothingDrafted(call);
    },
  );

  it.each([0, 1, 3])(
    '[T04] "filter coffee, two of them" is never read back as another number when the model reports %i',
    async (number) => {
      const call = await askedWhich();
      const heard = (
        await call.say('filter coffee, two of them', proposing(add('filter', number)))
      ).join(' ');
      expect(heard).not.toBe('');
      if (READS_AN_ADDITION.test(heard))
        expect(heard).toMatch(/to add two packets of filter coffee/);
      expect(call.done().sent).toBe(0);
    },
  );
});

describe('[T04] the answer names neither', () => {
  const PUT: readonly Put[] = [
    { how: 'an addition of the filter coffee', answers: proposing(add('filter')) },
    { how: 'an addition of the instant coffee', answers: proposing(add('coffee')) },
    { how: 'an addition of no item', answers: proposing({ do: 'add', items: [] }) },
    { how: 'a plain clarify', answers: NOT_UNDERSTOOD },
    { how: 'a clarify for an item', answers: intent({ kind: 'clarify', change: 'item' }) },
    {
      how: 'a question about the filter coffee',
      answers: reply([{ ask: 'unitPrice', items: ['filter'] }]),
    },
    { how: 'what the call cannot do', answers: UNSUPPORTED },
    { how: 'nonsense', answers: NONSENSE },
  ];

  it.each(['neither', 'neither of them'].flatMap((words) => PUT.map((put) => ({ words, ...put }))))(
    '[T04] "$words" drafts nothing, and a yes or a 1 after it sends nothing, when the model makes of it $how',
    async ({ words, answers }) => {
      const call = await askedWhich();
      expect(await call.say(words, answers), 'the caller hears something').not.toEqual([]);
      expectNothingDrafted(call);
      await call.say('Yes.', UNSUPPORTED);
      await call.press('1');
      expectNothingDrafted(call);
    },
  );

  it('[T04] [F04] "no, leave it" is taken as a no, with nothing drafted', async () => {
    const call = await askedWhich();
    expect(await call.say('no, leave it', proposing(add('filter')))).toEqual([
      'All right. Nothing was sent.',
    ]);
    expectNothingDrafted(call);
  });
});

describe('[T04] words that pick neither of the two', () => {
  const PUT: readonly Put[] = [
    { how: 'an addition of the filter coffee', answers: proposing(add('filter')) },
    { how: 'an addition of the instant coffee', answers: proposing(add('coffee')) },
    { how: 'a plain clarify', answers: NOT_UNDERSTOOD },
    {
      how: 'a question about the filter coffee',
      answers: reply([{ ask: 'unitPrice', items: ['filter'] }]),
    },
  ];

  it.each(
    ['yes', 'okay', 'no', 'not the filter one'].flatMap((words) =>
      PUT.map((put) => ({ words, ...put })),
    ),
  )(
    '[T04] "$words" alone drafts nothing, when the model makes of it $how',
    async ({ words, answers }) => {
      const call = await askedWhich();
      await call.say(words, answers);
      expectNothingDrafted(call);
      await call.press('1');
      expectNothingDrafted(call);
    },
  );
});

describe('[T04] the answer counts only for the last thing that was asked', () => {
  it.each(waysToPut('filter'))(
    '[T04] after another question of the caller was answered, "the filter one" adds nothing, when the model makes of it $how',
    async ({ answers }) => {
      const call = await askedWhich('staffed', ['tea']);
      const total = await call.say('what is my total', reply([{ ask: 'total' }]));
      expect(total.join(' ')).toContain('one hundred sixty rupees');
      expect(await call.say('the filter one', answers)).not.toEqual([]);
      expectNothingDrafted(call);
    },
  );

  it.each(waysToPut('filter'))(
    '[T04] after another question of the call, "the filter one" adds nothing, when the model makes of it $how',
    async ({ answers }) => {
      const call = await askedWhich('staffed', ['tea', 'bread']);
      const [asked = ''] = await call.say('how much is it', NOT_UNDERSTOOD);
      expect(asked).not.toBe('');
      expect(asked).not.toMatch(WHICH_COFFEE);
      expect(await call.say('the filter one', answers)).not.toEqual([]);
      expectNothingDrafted(call);
    },
  );

  it.each(NO_REQUEST_IN_IT)(
    '[T04] while the question of another request waits, "the filter one" adds nothing, when the model makes of it $how',
    async ({ answers }) => {
      const call = await askedWhich();
      const heard = await call.say('add a box of tea', proposing(add('tea', 1)));
      expect(heard).toEqual([expect.stringMatching(additionQuestion('tea', 1))]);
      await heardOut(call);
      const then = (await call.say('the filter one', answers)).join(' ');
      expect(then).not.toMatch(/Ask the cashier to add .*\bfilter coffee\b/);
      expect(draftsOf(call), 'no other draft').toBe(1);
      expect(call.done().sent).toBe(0);
    },
  );

  it.each(NO_REQUEST_IN_IT)(
    '[T04] also when that question waited before the caller was asked which coffee, and the model makes of it $how',
    async ({ answers }) => {
      const call = await callOn('empty');
      await call.say('add a box of tea', proposing(add('tea', 1)));
      await heardOut(call);
      await call.say('add a coffee', proposing({ do: 'add', items: [] }));
      const then = (await call.say('the filter one', answers)).join(' ');
      expect(then).not.toMatch(/Ask the cashier to add .*\bfilter coffee\b/);
      expect(call.done().sent).toBe(0);
    },
  );

  it.each(waysToPut('filter'))(
    '[T04] when the cashier has scanned the filter coffee since, no addition of it is read back, when the model makes of it $how',
    async ({ answers }) => {
      const call = await askedWhich();
      await scan(call, 'filter');
      const heard = (await call.say('the filter one', answers)).join(' ');
      expect(heard).not.toBe('');
      expect(heard).not.toMatch(READS_AN_ADDITION);
      expect(call.done().sent).toBe(0);
    },
  );
});

describe('[T04] a new question or request in the same words goes first', () => {
  it('[T04] "the filter one, and what is my total": the total is told, and no addition is read back', async () => {
    const call = await askedWhich('staffed', ['tea']);
    const heard = await call.say('the filter one, and what is my total', reply([{ ask: 'total' }]));
    expect(heard.join(' ')).toContain('one hundred sixty rupees');
    expect(heard.join(' ')).not.toMatch(READS_AN_ADDITION);
    expectNothingDrafted(call);
  });

  it('[T04] "how much is the filter one": the price is told, and no addition is read back', async () => {
    const call = await askedWhich();
    const heard = await call.say(
      'how much is the filter one',
      reply([{ ask: 'unitPrice', items: ['filter'] }]),
    );
    expect(heard.join(' ')).toContain('two hundred sixty rupees');
    expectNothingDrafted(call);
  });

  it.each(['the filter one, and what is my total', 'how much is the filter one'])(
    '[T04] "%s" adds nothing when the model leaves it open',
    async (words) => {
      const call = await askedWhich('staffed', ['tea']);
      expect(await call.say(words, NOT_UNDERSTOOD)).not.toEqual([]);
      expectNothingDrafted(call);
    },
  );

  it('[T04] "remove the tea" is the removal of the tea, and no coffee is read back', async () => {
    const call = await askedWhich('staffed', ['tea']);
    const removal = { do: 'remove', items: ['tea'] } as const;
    expect(await call.say('remove the tea', proposing(removal))).toEqual([
      readbackOf(ONE_TEA, removal),
    ]);
    expect(draftsOf(call)).toBe(1);
  });

  it('[T04] "remove the filter one" adds nothing: it is not on the bill', async () => {
    const call = await askedWhich('staffed', ['tea']);
    const heard = await call.say(
      'remove the filter one',
      proposing({ do: 'remove', items: ['filter'] }),
    );
    expect(heard).not.toEqual([]);
    expectNothingDrafted(call);
  });
});

describe('[T04] a yes is no answer to which', () => {
  it('[T04] "yes" and a 1 after the question send and draft nothing', async () => {
    const call = await askedWhich();
    await call.say('Yes.', UNSUPPORTED);
    expectNothingDrafted(call);
    await call.press('1');
    expectNothingDrafted(call);
  });
});
