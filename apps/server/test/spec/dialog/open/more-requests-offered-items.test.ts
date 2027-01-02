import type { Intent, IntentRef } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { IntentContext } from '../../../../src/ai/index.js';
import type { ModelReply } from '../resolve/resolver-harness.js';
import { MODES, UNSUPPORTED, callOn, type Mode, type OpenCall } from './call-open-support.js';
import {
  BY_THE_MOCK,
  WHICH_COFFEE,
  askedWhich,
  expectNothingDrafted,
  expectReadBackAndSent,
  scan,
  type Put,
} from './more-requests-open-support.js';
import { proposing, type ItemName } from './open-support.js';

/*
 * What the model is told of the call's question "Which coffee do you mean: instant coffee or filter
 * coffee?" (docs/TEST_PLAN.md, T04; docs/FEATURES.md, F04): every item that it offered, those of the
 * store too, in the order in which the question names them. The model of these tests reads the answer
 * from that alone. It looks at no earlier turn, so a whole call shows that the question is enough.
 */

/** The items that the waiting question offered, as a model finds them: each reference's label. */
function offeredIn({ pendingClarification, candidates, storeItems = [] }: IntentContext): {
  readonly ref: IntentRef;
  readonly label: string;
}[] {
  return (pendingClarification?.refs ?? []).map((ref) => {
    const item = [...candidates, ...storeItems].find((one) => one.ref === ref);
    if (item === undefined) throw new Error(`The question offers ${ref}, which was not sent.`);
    return { ref, label: item.label.toLowerCase() };
  });
}

/** The reply about the filter coffee, found among the items offered and nowhere else. */
const fromTheQuestion =
  (about: (ref: IntentRef) => Intent): ModelReply =>
  (context) => {
    const found = offeredIn(context).filter(({ label }) => label.startsWith('filter coffee'));
    const [only, ...others] = found;
    const unclear = only === undefined || others.length > 0;
    return { kind: 'intent', intent: unclear ? { kind: 'clarify' } : about(only.ref) };
  };

const ADDS: Put = {
  how: 'a model that looks at the question alone',
  answers: fromTheQuestion((ref) => ({ kind: 'addDraft', ref, quantity: 1 })),
};
const ASKS_ON_BILL: Put = {
  how: 'a model that looks at the question alone',
  answers: fromTheQuestion((ref) => ({
    kind: 'questions',
    questions: [{ ask: 'onBill', of: 'named', refs: [ref], number: 0 }],
  })),
};

const inEachMode = (...puts: readonly Put[]) =>
  MODES.flatMap((mode) => puts.map((put) => ({ mode, ...put })));

/** A 1 and a yes after the one that sent the request add no other. */
async function expectSentOnce(call: OpenCall): Promise<void> {
  await call.press('1');
  await call.say('Yes.', UNSUPPORTED);
  expect(call.h.fakes.requests.sent(), 'requests sent').toHaveLength(1);
}

describe('[T04] the answer to which coffee, read from the question alone', () => {
  it.each(inEachMode(ADDS, BY_THE_MOCK))(
    '[T04] "add a coffee", "the filter one" and a yes: one filter coffee is read back and sent once, on a $mode call with $how',
    async ({ mode, answers }) => {
      const call = await askedWhich(mode);
      const heard = await call.say('the filter one', answers);
      await expectReadBackAndSent(call, heard, 'filter', 1);
      await expectSentOnce(call);
    },
  );

  it.each(inEachMode(ASKS_ON_BILL, BY_THE_MOCK))(
    '[T04] [T06] "Filter coffee is not what I want." is not read back, and a 1 or a yes after it sends nothing, on a $mode call with $how',
    async ({ mode, answers }) => {
      const call = await askedWhich(mode);
      const heard = await call.say('Filter coffee is not what I want.', answers);
      // The fact that was asked for: the model found the item.
      expect(heard).toEqual([expect.stringMatching(/^Filter coffee is not on your bill\./)]);
      expectNothingDrafted(call);
      await call.press('1');
      await call.say('Yes.', UNSUPPORTED);
      expectNothingDrafted(call);
    },
  );

  it.each(['remove it', 'make it two', 'add that one'])(
    '[T04] [T06] "%s" is about none of the items that were only offered: the built-in mock provider makes no request of it',
    async (words) => {
      const call = await askedWhich();
      expect(await call.say(words, BY_THE_MOCK.answers)).not.toEqual([]);
      expectNothingDrafted(call);
    },
  );
});

describe('[T04] the items that the question offered, as the model is sent them', () => {
  /** The coffees in the order in which the question names them. */
  const namedIn = (question: string): string[] =>
    question.match(/\b(?:instant|filter) coffee\b/g) ?? [];

  /** The caller is asked which coffee, with these on the bill. Gives the question. */
  async function asked(
    mode: Mode,
    scanned: readonly ItemName[],
  ): Promise<{ readonly call: OpenCall; readonly question: string }> {
    const call = await callOn('empty', mode);
    for (const item of scanned) await scan(call, item);
    const heard = await call.say('add a coffee', proposing({ do: 'add', items: [] }));
    expect(heard).toEqual([expect.stringMatching(WHICH_COFFEE)]);
    return { call, question: heard[0] ?? '' };
  }

  it.each(
    MODES.flatMap((mode) => [
      { mode, where: 'both in the store', scanned: [], lists: { instant: 's', filter: 's' } },
      {
        mode,
        where: 'only the instant one on the bill',
        scanned: ['coffee'] as const,
        lists: { instant: 'r', filter: 's' },
      },
      {
        mode,
        where: 'only the filter one on the bill',
        scanned: ['filter'] as const,
        lists: { instant: 's', filter: 'r' },
      },
    ]),
  )(
    '[T04] both coffees, in the order in which the question names them, with $where on a $mode call',
    async ({ mode, scanned, lists }) => {
      const { call, question } = await asked(mode, scanned);
      await call.say('the filter one', UNSUPPORTED);
      const context = call.model.contexts.at(-1);
      if (context === undefined) throw new Error('The model was not asked.');
      expect(context.pendingClarification?.kind).toBe('whichItem');
      const offered = offeredIn(context);
      expect(offered.map(({ label }) => label.replace(/ \d.*$/, ''))).toEqual(namedIn(question));
      for (const { ref, label } of offered) {
        const list = label.startsWith('instant') ? lists.instant : lists.filter;
        expect(ref, label).toMatch(new RegExp(`^${list}\\d+$`));
      }
    },
  );

  it.each(MODES)(
    '[T04] with the instant coffee on the bill, "the filter one" and a yes still add one filter coffee, once, on a %s call',
    async (mode) => {
      const { call } = await asked(mode, ['coffee']);
      const heard = await call.say('the filter one', ADDS.answers);
      await expectReadBackAndSent(call, heard, 'filter', 1);
      await expectSentOnce(call);
    },
  );
});
