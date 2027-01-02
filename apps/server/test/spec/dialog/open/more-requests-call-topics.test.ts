import type { RequestTopic } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { HOW_TO_ANSWER, MODES, callOn, heardOut } from './call-open-support.js';
import {
  callCashier,
  expectAskedAgain,
  expectNothingDrafted,
} from './more-requests-open-support.js';
import { labelOf, proposing, skuOf, type ItemName } from './open-support.js';

/*
 * A call for the cashier that the words of the caller do not bear out (docs/TEST_PLAN.md, T04;
 * docs/FEATURES.md, F04): words that only confirm or approve ask for nothing, and a request for help
 * about another item than the one that the caller names is not read back.
 */

describe('[T04] words that only confirm or approve are no request for the cashier', () => {
  it.each(
    ['yes please', 'send it', 'approve my request', 'i confirm, go ahead'].flatMap((words) =>
      MODES.map((mode) => ({ words, mode })),
    ),
  )(
    '[T04] "$words" on a $mode call reads nothing back, when the model makes of it a wish to talk with the cashier',
    async ({ words, mode }) => {
      const call = await callOn('sample', mode);
      const heard = await call.say(words, proposing(callCashier('talk')));
      expect(heard.join(' ')).not.toMatch(/Ask the cashier/);
      expectNothingDrafted(call);
      await call.press('1');
      expectNothingDrafted(call);
    },
  );
});

describe('[T04] the item of a request for help is the one that the model refers to, and only when the words bear it out', () => {
  const NAMING: readonly {
    words: string;
    topic: RequestTopic;
    named: ItemName;
    proposed: ItemName;
  }[] = [
    { words: 'is the tea strong, ask him', topic: 'itemQuestion', named: 'tea', proposed: 'rice' },
    {
      words: 'i have a question for the cashier about the tea',
      topic: 'itemQuestion',
      named: 'tea',
      proposed: 'bread',
    },
    {
      words: 'the bread packet is open',
      topic: 'itemReplacement',
      named: 'bread',
      proposed: 'rice',
    },
  ];

  it.each(NAMING)(
    '[T04] [T06] "$words" is asked for again, and a 1 or a yes after it sends nothing, when the model refers to the $proposed and not to the $named',
    async ({ words, topic, proposed }) => {
      const call = await callOn('sample');
      await expectAskedAgain(call, await call.say(words, proposing(callCashier(topic, proposed))));
    },
  );

  it.each(NAMING)(
    '[T04] "$words" is about the $named and sent by the yes, when the model refers to the $named',
    async ({ words, topic, named }) => {
      const call = await callOn('sample');
      const heard = await call.say(words, proposing(callCashier(topic, named)));
      expect(heard).toHaveLength(1);
      const [question = ''] = heard;
      expect(question).toMatch(/^Ask the cashier\b/);
      expect(question.endsWith(`?${HOW_TO_ANSWER}`), question).toBe(true);
      expect(question).toMatch(new RegExp(`\\b${labelOf(named)}\\b`, 'i'));
      await heardOut(call);
      expect(call.done().sent, 'sent before the yes').toBe(0);
      await call.say('Yes.');
      const lineId = call.h.fakes.register.line(skuOf(named))?.lineId;
      expect(lineId).toBeDefined();
      expect(call.h.fakes.requests.sent()).toMatchObject([{ kind: 'topic', topic, lineId }]);
    },
  );
});
