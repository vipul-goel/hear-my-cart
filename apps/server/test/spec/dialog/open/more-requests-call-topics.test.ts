import type { RequestTopic } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { HOW_TO_ANSWER, MODES, callOn, heardOut } from './call-open-support.js';
import { callCashier, expectNothingDrafted } from './more-requests-open-support.js';
import { labelOf, proposing, skuOf, type ItemName } from './open-support.js';

/*
 * A call for the cashier that the words of the caller do not bear out (docs/TEST_PLAN.md, T04;
 * docs/FEATURES.md, F04): words that only confirm or approve ask for nothing, and a request for help
 * names no item that the caller did not name.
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

describe('[T04] the item of a request for help is one that the words name', () => {
  it.each<{ words: string; topic: RequestTopic; named: ItemName; proposed: ItemName }>([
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
  ])(
    '[T04] "$words" is about the $named or about no item, when the model refers to the $proposed',
    async ({ words, topic, named, proposed }) => {
      const call = await callOn('sample');
      const heard = await call.say(words, proposing(callCashier(topic, proposed)));
      expect(heard).toHaveLength(1);
      const [question = ''] = heard;
      expect(question).toMatch(/^Ask the cashier\b/);
      expect(question.endsWith(`?${HOW_TO_ANSWER}`), question).toBe(true);
      expect(question).not.toMatch(new RegExp(`\\b${labelOf(proposed)}\\b`, 'i'));
      expect(question).toMatch(new RegExp(`\\b(?:${labelOf(named)}|item)\\b`, 'i'));
      await heardOut(call);
      await call.say('Yes.');
      const sent = call.h.fakes.requests.sent();
      expect(sent).toMatchObject([{ kind: 'topic', topic }]);
      const wrong = call.h.fakes.register.line(skuOf(proposed))?.lineId;
      expect(wrong).toBeDefined();
      expect(JSON.stringify(sent)).not.toContain(JSON.stringify(wrong));
    },
  );
});
