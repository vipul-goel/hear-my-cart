import { describe, expect, it } from 'vitest';

import { NOT_UNDERSTOOD, callOn } from './call-open-support.js';
import {
  ADDITION_LIMIT,
  LINE_LIMIT,
  WHICH_COFFEE,
  add,
  expectAskedAgain,
  expectNothingDrafted,
  expectReadBackAndSent,
} from './more-requests-open-support.js';
import { proposing, type ItemName, type Proposed } from './open-support.js';

/*
 * An item that the store sells and that is not on the bill, asked for on the sample bill, where the
 * instant coffee is and the filter coffee is not (docs/TEST_PLAN.md, T04; docs/FEATURES.md, F04). Only
 * a reply of the model that holds that addition leads to its readback. When the reply lacks the item
 * or has the form of a change of a line, the caller is asked to say it again.
 */

const change = (to: Proposed['do'], item: ItemName, number: number): Proposed => ({
  do: to,
  items: [item],
  number,
});

describe('[T04] an item of the store is added only when the reply holds that addition', () => {
  const ASKED_FOR = [
    {
      words: 'add a filter coffee',
      how: 'an addition without an item',
      proposed: { do: 'add', items: [] },
      quantity: 1,
    },
    {
      words: 'add a filter coffee',
      how: 'a quantity of one',
      proposed: change('setQuantity', 'filter', 1),
      quantity: 1,
    },
    {
      words: 'add a filter coffee',
      how: 'a change by one',
      proposed: change('changeQuantity', 'filter', 1),
      quantity: 1,
    },
    {
      words: 'i want two more filter coffees',
      how: 'a change by two',
      proposed: change('changeQuantity', 'filter', 2),
      quantity: 2,
    },
    {
      words: 'i want filter coffee, two packets',
      how: 'a quantity of two',
      proposed: change('setQuantity', 'filter', 2),
      quantity: 2,
    },
  ] satisfies readonly {
    words: string;
    how: string;
    proposed: Proposed;
    quantity: number;
  }[];

  it.each(ASKED_FOR)(
    '[T04] [T06] "$words" is asked for again, and a 1 or a yes after it sends nothing, when the reply is $how',
    async ({ words, proposed }) => {
      const call = await callOn('sample');
      await expectAskedAgain(call, await call.say(words, proposing(proposed)));
    },
  );

  it.each([...new Map(ASKED_FOR.map(({ words, quantity }) => [words, quantity]))])(
    '[T04] "%s" is read back as an addition of %i and sent by the yes, when the reply is that addition',
    async (words, quantity) => {
      const call = await callOn('sample');
      const heard = await call.say(words, proposing(add('filter', quantity)));
      await expectReadBackAndSent(call, heard, 'filter', quantity);
    },
  );

  it('[T04] "remove the filter coffee" is still told that it is not on the bill', async () => {
    const call = await callOn('sample');
    expect(
      await call.say('remove the filter coffee', proposing({ do: 'remove', items: ['filter'] })),
    ).toEqual(['Filter coffee is not on the bill.']);
    expectNothingDrafted(call);
  });
});

describe('[T04] "add a coffee" with one of the two coffees on the bill', () => {
  it.each([
    { how: 'lists both', items: ['coffee', 'filter'] },
    { how: 'picks the instant coffee', items: ['coffee'] },
    { how: 'picks the filter coffee', items: ['filter'] },
  ] satisfies readonly { how: string; items: ItemName[] }[])(
    '[T04] the caller is asked which of the two, and nothing is drafted, when the model $how',
    async ({ items }) => {
      const call = await callOn('sample');
      expect(await call.say('add a coffee', proposing({ do: 'add', items }))).toEqual([
        expect.stringMatching(WHICH_COFFEE),
      ]);
      expectNothingDrafted(call);
    },
  );

  it('[T04] "the filter one" then is the addition of the filter coffee, when the model proposes it', async () => {
    const call = await callOn('sample');
    expect(
      await call.say('add a coffee', proposing({ do: 'add', items: ['coffee', 'filter'] })),
    ).toEqual([expect.stringMatching(WHICH_COFFEE)]);
    await expectReadBackAndSent(
      call,
      await call.say('the filter one', proposing(add('filter', 1))),
      'filter',
      1,
    );
  });

  it('[T04] [T06] "the filter one" then is asked for again, and a 1 or a yes after it sends nothing, when the model finds no request in it', async () => {
    const call = await callOn('sample');
    expect(
      await call.say('add a coffee', proposing({ do: 'add', items: ['coffee', 'filter'] })),
    ).toEqual([expect.stringMatching(WHICH_COFFEE)]);
    await expectAskedAgain(call, await call.say('the filter one', NOT_UNDERSTOOD));
  });
});

describe('[T04] the two limits', () => {
  it('[T04] an addition takes one to ninety-nine, and its line does not say zero', async () => {
    const call = await callOn('sample');
    const heard = await call.say('add 150 filter coffees', proposing(add('filter', 150)));
    expect(heard).toEqual([expect.stringMatching(ADDITION_LIMIT)]);
    expect(heard.join(' ')).not.toMatch(/\bzero\b/);
    expectNothingDrafted(call);
  });

  it.each([
    { words: 'make the tea 150', proposed: change('setQuantity', 'tea', 150) },
    { words: 'add ninety nine more boxes of tea', proposed: add('tea', 99) },
  ])(
    '[T04] "$words", for a line of the bill, keeps the line from zero to ninety-nine',
    async ({ words, proposed }) => {
      const call = await callOn('sample');
      expect(await call.say(words, proposing(proposed))).toEqual([LINE_LIMIT]);
      expectNothingDrafted(call);
    },
  );
});
