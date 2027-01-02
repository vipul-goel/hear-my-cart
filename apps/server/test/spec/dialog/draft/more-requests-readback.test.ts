import { REQUEST_TOPICS, type RequestTopic } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  ADD_ONE,
  FRESH,
  HOW_TO_SEND,
  MoreCall,
  adds,
  askingFor,
  calls,
  freshly,
  type Ask,
} from './more-requests-consent-support.js';
import { REFUSED } from './spoken-consent-support.js';

/*
 * What is read back is what is sent (docs/TEST_PLAN.md, T06; docs/FEATURES.md, F05): of an item to be
 * added its name, its size, how many and the price of the store's list; of a topic the topic, and the
 * item where it has one, and nothing more. Then how to answer. The item of an addition can come on the
 * bill meanwhile, and then nothing is sent.
 */

/** What each topic has to name, in the plain words of a shopper, and what it may not claim. */
const NAMES: Readonly<Record<RequestTopic, RegExp>> = {
  itemQuestion: /\b(?:question )?about\b/,
  itemReplacement: /\b(?:different|another|other|replace|exchange)\b/,
  itemNotInStore: /\b(?:item|something|product)\b/,
  bag: /\bbag\b/,
  packingHelp: /\b(?:pack\w*|carry\w*)\b/,
  payment: /\b(?:pay\w*)\b/,
  receipt: /\breceipt\b/,
  wait: /\bwait\b/,
  talk: /\b(?:talk|speak|come|help)\b/,
};
/** Nothing of these happened, and no reason was asked for. */
const CLAIMS =
  /\b(?:was given|has come|was exchanged|was paid|has paid|because|torn|broken|damaged)\b/i;

const LINE_TOPIC: readonly RequestTopic[] = ['itemQuestion', 'itemReplacement'];

const topicAsk = (topic: RequestTopic, item?: 'bread'): Ask => ({
  title: topic,
  words: 'Please see to this for me, kindly and at once.',
  step: calls(topic, item),
  offered: false,
  question: {
    like: [NAMES[topic], ...(item === undefined ? [] : [/\bbread\b/])],
    unlike: /kindly|at once|rupees/i,
  },
  wanted: { kind: 'topic', topic, about: item === undefined ? null : 'BRD' },
});

const TOPICS: readonly Ask[] = [
  ...REQUEST_TOPICS.map((topic) => topicAsk(topic)),
  ...LINE_TOPIC.map((topic) => topicAsk(topic, 'bread')),
];

describe('[T06] the question of a topic', () => {
  it.each(
    TOPICS.map((ask) => {
      const about = ask.wanted.kind === 'topic' && ask.wanted.about !== null;
      return [`${ask.title}${about ? ' about the bread' : ''}`, ask] as const;
    }),
  )('[T06] %s: it names the topic and nothing else, and exactly that is sent', async (_t, ask) => {
    const call = await askingFor(ask, 'staffed', 'event');
    expect(call.asks).not.toMatch(CLAIMS);
    if (ask.wanted.kind === 'topic' && ask.wanted.about === null) {
      expect(call.asks).not.toMatch(/\b(?:coffee|rice|bread|tea)\b/i);
    }
    await call.freshYes();
    call.expectSentOnly();
  });

  it('[T06] no two topics are read back in the same words', async () => {
    const said: string[] = [];
    for (const ask of TOPICS) said.push((await askingFor(ask, 'staffed', 'event')).asks);
    expect(new Set(said).size).toBe(TOPICS.length);
  });

  it.each(LINE_TOPIC)(
    '[T06] %s about an item of the store that is not on the bill is read and sent without an item',
    async (topic) => {
      const ask = { ...topicAsk(topic), step: calls(topic, 'filter coffee') };
      const call = await askingFor(ask, 'staffed', 'event');
      expect(call.asks).not.toMatch(/coffee/i);
      await call.freshYes();
      call.expectSentOnly();
    },
  );
});

describe('[T06] the question of an addition', () => {
  it.each([
    [2, 'two packets', 'Add two packets of filter coffee.'],
    [12, 'twelve packets', 'Add twelve packets of filter coffee.'],
    [99, 'ninety nine packets', 'Add ninety-nine packets of filter coffee.'],
  ])(
    '[T06] %i of it: the number, the name, the size and the price, and that number is sent',
    async (quantity, said, words) => {
      const ask: Ask = {
        ...ADD_ONE,
        words,
        step: adds('filter coffee', quantity),
        question: {
          like: [
            new RegExp(`^Ask the cashier to add ${said} of filter coffee, two hundred grams\\b`),
            /\btwo hundred sixty rupees\b/,
          ],
          unlike: /some|₹|\d/,
        },
        wanted: { kind: 'addItem', sku: 'COF-F', quantity },
      };
      const call = await askingFor(ask, 'staffed', 'event');
      await freshly(call, '1');
      call.expectSentOnly();
    },
  );

  // docs/FEATURES.md, F04: the number follows from one that the caller said, and is one when none was.
  it.each([
    ['Add some filter coffee.', 2, 'one'],
    ['Add some filter coffee.', 12, 'one'],
    ['Add some filter coffee.', 99, 'one'],
    ['Add two packets of filter coffee.', 1, 'two'],
    ['Add two packets of filter coffee.', 3, 'two'],
    ['Add two packets of filter coffee.', 12, 'two'],
  ])(
    '[T04][T06] "%s" taken for %i: that number is never read back and never sent',
    async (words, proposed, said) => {
      const call = new MoreCall(ADD_ONE, 'staffed', 'event');
      await call.linked();
      call.reply(words, adds('filter coffee', proposed));
      const before = call.lines().length;
      await call.speak(words);
      await call.hearOut();
      await call.pass(400);
      await call.press('1');
      await call.answer('Yes.');
      await call.silence(6_000);
      const asked = call
        .lines()
        .slice(before)
        .flatMap((line) => /Ask the cashier to add (.+?) packets?\b/.exec(line)?.[1] ?? []);
      expect(asked.filter((number) => number !== said)).toEqual([]);
      const sent = call.fakes.requests.sent();
      const allowed = { one: 1, two: 2 }[said];
      expect(
        sent.filter((request) => request.kind !== 'addItem' || request.quantity !== allowed),
      ).toEqual([]);
      if (asked.length === 0) call.expectNoneSent('nothing was read back');
    },
  );

  it('[T04][T06] with no number said it is one', async () => {
    const call = await askingFor(
      { ...ADD_ONE, words: 'Add some filter coffee.' },
      'staffed',
      'event',
    );
    await call.freshYes();
    call.expectSentOnly();
  });

  it('[T06] with a list of the store that cannot be read, it is read without a price', async () => {
    const question = 'Ask the cashier to add one packet of filter coffee, two hundred grams?';
    const call = new MoreCall({ ...ADD_ONE, question }, 'staffed', 'event');
    await call.linked();
    const { query } = call.fakes;
    const view = query.view.bind(query);
    const withoutList = { ...ADD_ONE, question };
    await call.reads({
      ...withoutList,
      step: (context) => {
        query.view = () => {
          const now = view();
          return now.available ? { ...now, store: null } : now;
        };
        return withoutList.step(context);
      },
    });
    await call.freshYes();
    call.expectSentOnly();
  });

  it('[T06] one more of an item that is on the bill is a change of its line, as it always was', async () => {
    const call = new MoreCall(ADD_ONE, 'staffed', 'event');
    await call.linked();
    call.reply('One more tea.', adds('tea', 1));
    call.heard();
    await call.speak('One more tea.');
    expect(call.heard()).toEqual([
      `Tea, 250 g box. Ask the cashier to change one box to two?${HOW_TO_SEND}`,
    ]);
    await freshly(call, '1');
    expect(call.fakes.requests.sent()).toMatchObject([
      { kind: 'setQuantity', proposedQuantity: 2 },
    ]);
  });
});

describe.each(['event', 'scripted'] as const)(
  '[T06] the item of an addition comes on the bill under the question, %s tracker',
  (tracker) => {
    const WHEN = [
      ['while the question is read', () => Promise.resolve()],
      ['once it was heard out', (call: MoreCall) => call.untilArmed()],
    ] as const;

    it.each(WHEN.flatMap(([when, until]) => FRESH.map((way) => [when, way, until] as const)))(
      '[T06] %s, then a %s: nothing is sent, and the call says what the bill shows now',
      async (_when, way, until) => {
        const call = await askingFor(ADD_ONE, 'staffed', tracker);
        await until(call);
        call.fakes.register.scan('COF-F');
        await call.hearOut();
        await call.pass(400);
        if (way === '1') await call.press('1');
        else await call.answer('Yes.');
        call.expectNoneSent();
        await call.silence(3_000);
        const said = call.heardBesideTheBill();
        expect(said.join(' ')).toMatch(/\bfilter coffee\b/i);
        expect(said.join(' ')).toMatch(/\bone packet\b/i);
        expect(said.join(' ')).toMatch(/\bnothing was sent\b/i);
        expect(said).not.toContain('Sending your request.');
        await call.press('1');
        await call.answer('Yes.');
        await call.silence(3_000);
        call.expectNoneSent();
      },
    );

    it.each(WHEN.flatMap(([when, until]) => FRESH.map((way) => [when, way, until] as const)))(
      '[T06] %s and is off it again before a %s: nothing is sent either, and no packet is claimed',
      async (_when, way, until) => {
        const call = await askingFor(ADD_ONE, 'staffed', tracker);
        await until(call);
        call.fakes.register.scan('COF-F');
        call.fakes.register.setQuantity('COF-F', 0);
        await call.hearOut();
        await call.pass(400);
        if (way === '1') await call.press('1');
        else await call.answer('Yes.');
        call.expectNoneSent();
        await call.silence(3_000);
        const said = call.heardBesideTheBill();
        expect(said.join(' ')).toMatch(/\bnothing was sent\b/i);
        expect(said.join(' ')).not.toMatch(/\bone packet (?:of filter coffee )?is on\b/i);
        expect(said).not.toContain('Sending your request.');
      },
    );

    it('[T06] once it is off the bill again it can be asked for anew, and that one is sent once', async () => {
      const call = await askingFor(ADD_ONE, 'staffed', tracker);
      await call.untilArmed();
      call.fakes.register.scan('COF-F');
      call.fakes.register.setQuantity('COF-F', 0);
      await call.silence(6_000);
      if (call.gate() !== 'none') {
        await call.speak('No.');
        expect(call.heard()).toContain(REFUSED.draft);
      }
      await call.silence(6_000);
      await call.reads();
      await call.freshYes();
      call.expectSentOnly();
    });

    it('[T06] another item that is scanned changes nothing: the yes sends the addition', async () => {
      const call = await askingFor(ADD_ONE, 'staffed', tracker);
      await call.untilArmed();
      call.fakes.register.scan('TEA');
      await call.answer('Yes.');
      call.expectSentOnly();
    });
  },
);
