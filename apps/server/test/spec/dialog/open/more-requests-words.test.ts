import { describe, expect, it } from 'vitest';

import { callOn } from './call-open-support.js';
import {
  ADD_SENTENCES,
  EVERY_ADDITION,
  NOT_ADDING,
  NOT_UNDERSTOOD_AT_ALL,
  TOPIC_SENTENCES,
  add,
  callCashier,
  cameOf,
  expectNothingDrafted,
  expectReadBackAndSent,
  leadsToARequest,
  type Put,
} from './more-requests-open-support.js';
import { harnessWith, inShort, proposing, sayAfresh, skuOf } from './open-support.js';

/*
 * What a caller's words lead to, before anything is read back: an addition, a topic for the cashier,
 * the change of a line that is on the bill, or nothing (docs/TEST_PLAN.md, T04; docs/FEATURES.md,
 * F04). The application decides over the bill and the words, whatever the model proposes.
 */

describe('[T04] an item of the store that is not on the bill', () => {
  it.each(ADD_SENTENCES)(
    '[T04] "$words" asks for $quantity $item to be added',
    async ({ words, item, number, quantity, bill = 'sample' }) => {
      const harness = harnessWith(bill);
      const resolution = await sayAfresh(harness, words, proposing(add(item, number)));
      expect(cameOf(harness, resolution)).toBe(`add ${String(quantity)} ${item}`);
    },
  );

  it.each([
    ['i also want two packets of filter coffee', 5],
    ['add a filter coffee', 3],
    ['add a hundred filter coffees', 99],
  ])(
    '[T04] "%s" is not taken as %i when the model proposes that number: it does not follow from the words',
    async (words, number) => {
      const harness = harnessWith('sample');
      const resolution = await sayAfresh(harness, words, proposing(add('filter', number)));
      expect(cameOf(harness, resolution)).not.toMatch(/^add /);
    },
  );
});

describe('[T04] words for more than one that give no number', () => {
  const WORDS = [
    'Add a couple of filter coffees.',
    'Add a few filter coffees.',
    'Add several filter coffees.',
    'Add filter coffee twice.',
  ];
  const REPLIES: readonly Put[] = [
    ...[0, 1, 2, 3].map((number) => ({
      how: `an addition with the number ${String(number)}`,
      answers: proposing(add('filter', number)),
    })),
    ...NOT_UNDERSTOOD_AT_ALL,
  ];

  it.each(WORDS.flatMap((words) => REPLIES.map((put) => ({ words, ...put }))))(
    '[T04] "$words" is never read back as one: the caller is asked to say it again, when the model gives $how',
    async ({ words, answers }) => {
      const call = await callOn('sample');
      const heard = await call.say(words, answers);
      expect(heard.join(' ')).not.toMatch(/Ask the cashier to add/);
      expectNothingDrafted(call);
      await call.press('1');
      expectNothingDrafted(call);
      expect(heard).toEqual(["Sorry, I didn't catch that. Please say it again."]);
    },
  );

  it.each(['lots of', 'a bunch of', 'a handful of'])(
    '[T04] "%s" gives no number either: the caller is asked to say it again, whatever the model gives',
    async (amount) => {
      for (const { how, answers } of REPLIES) {
        const call = await callOn('sample');
        const heard = await call.say(`Add ${amount} filter coffees.`, answers);
        expect(heard, how).toEqual(["Sorry, I didn't catch that. Please say it again."]);
        expectNothingDrafted(call);
        await call.press('1');
        expectNothingDrafted(call);
      }
    },
  );

  it('[T04] "Add a filter coffee, many thanks." is read back as one and sent by the yes, when the model proposes it', async () => {
    const call = await callOn('sample');
    const heard = await call.say('Add a filter coffee, many thanks.', proposing(add('filter', 1)));
    await expectReadBackAndSent(call, heard, 'filter', 1);
  });

  it.each([0, 1])(
    '[T04] "Add some filter coffee." stays one, when the model reports the number %i',
    async (number) => {
      const call = await callOn('sample');
      const heard = await call.say('Add some filter coffee.', proposing(add('filter', number)));
      await expectReadBackAndSent(call, heard, 'filter', 1);
    },
  );
});

describe('[T04] an item that is on the bill', () => {
  it.each([
    ['one more tea', 'tea', 1, 2],
    ['one more tea please', 'tea', 0, 2],
    ['add another box of tea', 'tea', 1, 2],
    ['add two more boxes of tea', 'tea', 2, 3],
    ['add a loaf of bread', 'bread', 1, 2],
    ['get me another packet of instant coffee', 'coffee', 1, 3],
  ] as const)(
    '[T04] "%s" is a change of its line to an absolute number, not an addition',
    async (words, item, number, to) => {
      const harness = harnessWith('sample');
      const resolution = await sayAfresh(harness, words, proposing(add(item, number)));
      expect(cameOf(harness, resolution)).toBe(`change ${item} to ${String(to)}`);
    },
  );

  it('[T04] what would take the line above ninety-nine is no request', async () => {
    const harness = harnessWith('sample');
    const words = 'add ninety nine more boxes of tea';
    const resolution = await sayAfresh(harness, words, proposing(add('tea', 99)));
    expect(leadsToARequest(resolution)).toBe(false);
  });
});

describe.each(NOT_ADDING)('[T04] %s about adding is no request', (_kind, sentences) => {
  it.each(sentences)('[T04] "%s" adds nothing, whatever the model proposes', async (words) => {
    const harness = harnessWith('sample');
    const led: string[] = [];
    for (const proposed of EVERY_ADDITION) {
      const resolution = await sayAfresh(harness, words, proposing(proposed));
      if (leadsToARequest(resolution)) {
        led.push(`${inShort(proposed)} -> ${cameOf(harness, resolution)}`);
      }
    }
    expect(led).toEqual([]);
  });
});

describe('[T04] the help of the cashier', () => {
  it.each(TOPIC_SENTENCES)(
    '[T04] "$words" is the topic $topic, and nothing else',
    async ({ words, topic, item }) => {
      const harness = harnessWith('sample');
      const resolution = await sayAfresh(harness, words, proposing(callCashier(topic, item)));
      expect(cameOf(harness, resolution)).toBe('a topic');
      const lineId =
        item === undefined
          ? null
          : harness.basket().lines.find((line) => line.item.sku === skuOf(item))?.lineId;
      expect(resolution).toMatchObject({ asked: { topic: { topic, lineId } } });
    },
  );

  it('[T04] a topic that the model ties to an item that is not on the bill is about no item', async () => {
    const harness = harnessWith('sample');
    const words = 'i have a question for the cashier about the filter coffee';
    const resolution = await sayAfresh(
      harness,
      words,
      proposing(callCashier('itemQuestion', 'filter')),
    );
    expect(resolution).toMatchObject({
      kind: 'cashier',
      asked: { kind: 'topic', topic: { topic: 'itemQuestion', lineId: null } },
    });
  });

  it.each([
    ["i don't want a bag", 'bag'],
    ['no bag please', 'bag'],
    ['i do not need a receipt', 'receipt'],
    ["don't call anyone", 'talk'],
    ['there is no need to call the cashier', 'talk'],
  ] as const)('[F04] "%s" declines help, and no topic is taken from it', async (words, topic) => {
    const harness = harnessWith('sample');
    const resolution = await sayAfresh(harness, words, proposing(callCashier(topic)));
    expect(leadsToARequest(resolution)).toBe(false);
  });
});
