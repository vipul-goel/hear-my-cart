import { describe, expect, it } from 'vitest';

import { createLogger } from '../../../../src/logging/index.js';
import { createResolver } from '../../../../src/voice/dialog/resolve/index.js';
import { names } from '../queries/spoken.js';
import {
  ITEM_NAMES,
  answersTo,
  cameTo,
  expectAmounts,
  harnessWith,
  labelOf,
  questionsOf,
  reply,
  sayAfresh,
  wanted,
  type ItemName,
} from './open-support.js';
import { QUESTION_KINDS, QUESTION_SENTENCES, type QuestionSentence } from './question-sentences.js';

/*
 * Questions in the caller's own words. The reply is what a language model that understood them
 * would give. What the call answers is checked in two steps: that exactly these questions are
 * taken up, in this order, and that the words state the facts of the bill and nothing else.
 */

function expectAnswer(sentence: QuestionSentence, text: string): void {
  const { says = [], may = [], like = [], unlike = [], names: named = [], without = [] } = sentence;
  expectAmounts(text, says, may);
  for (const item of named) {
    expect(names(text, labelOf(item)), `${item} is named in: ${text}`).toBe(true);
  }
  for (const item of without) {
    expect(names(text, labelOf(item)), `${item} is not named in: ${text}`).toBe(false);
  }
  for (const pattern of like) expect(text).toMatch(pattern);
  for (const pattern of unlike) expect(text).not.toMatch(pattern);
}

describe.each(QUESTION_KINDS)(
  '[T04] questions in the caller’s own words: %s',
  (_kind, sentences) => {
    it.each(sentences.map((sentence) => [sentence.words, sentence] as const))(
      '[F02] "%s" is answered',
      async (words, sentence) => {
        const harness = harnessWith(sentence.bill ?? 'sample');
        const resolution = await sayAfresh(harness, words, reply(sentence.asks));

        expect(questionsOf(harness, resolution), cameTo(harness, resolution)).toEqual(
          wanted(sentence.asks),
        );
        expect(harness.draftsRequested()).toBe(0);

        const { said, open } = answersTo(harness, resolution);
        expectAnswer(sentence, said);
        expectAnswer(sentence, open);
      },
    );
  },
);

describe('[T04] the item of a question', () => {
  const ofOneItem = QUESTION_SENTENCES.flatMap(({ words, asks, bill }) => {
    const [asked, another] = asks;
    const [item, second] = asked?.items ?? [];
    return asked === undefined ||
      another !== undefined ||
      item === undefined ||
      second !== undefined
      ? []
      : [{ words, asked, item, bill: bill ?? 'sample' } as const];
  });

  it.each(ofOneItem.filter(({ asked }) => asked.ask !== 'noData'))(
    '[F02] "$words" is answered about the $item, also when the reply lists another item',
    async ({ words, asked, item, bill }) => {
      const harness = harnessWith(bill);
      const others = ITEM_NAMES.filter((name): name is ItemName => name !== item);
      for (const other of others) {
        const resolution = await sayAfresh(harness, words, reply([{ ...asked, items: [other] }]));
        expect(
          questionsOf(harness, resolution),
          `the reply lists ${other}: ${cameTo(harness, resolution)}`,
        ).toEqual(wanted([asked]));
      }
    },
  );

  // To such a question the call offers a request to the cashier, and its item would be the item of
  // that request. "The words ... never put another item ... in the place of the one proposed"
  // (docs/FEATURES.md, F04). So where the reply lists another item than the words name, it is about none.
  it.each(ofOneItem.filter(({ asked }) => asked.ask === 'noData'))(
    '[F02][F04] "$words" has no answer in the data, and is about no item when the reply lists another one than the $item',
    async ({ words, item, bill }) => {
      const harness = harnessWith(bill);
      for (const other of ITEM_NAMES.filter((name) => name !== item)) {
        const resolution = await sayAfresh(
          harness,
          words,
          reply([{ ask: 'noData', items: [other] }]),
        );
        expect(
          questionsOf(harness, resolution),
          `the reply lists ${other}: ${cameTo(harness, resolution)}`,
        ).toEqual([{ ask: 'noData', of: 'named', items: [], number: 0 }]);
      }
    },
  );
});

describe('[F04] help', () => {
  it('[F04] "help" leads to help', async () => {
    // A resolver of its own, with a log that keeps nothing: the harness looks for the caller's words
    // in its log, where "help" stands anyway as the fixed name of what they led to.
    const { config, facades, scheduler } = harnessWith('sample');
    const resolver = createResolver({
      call: facades.callHandle,
      config,
      logger: createLogger({ level: 'silent' }),
      clock: scheduler,
      scheduler,
      intents: {
        provider: 'fake',
        propose: () => Promise.resolve({ ok: true, intent: { kind: 'help' } }),
      },
      facades,
    });
    const resolution = await resolver.resolve({
      utterance: 'help',
      signal: new AbortController().signal,
    });
    expect(resolution).toEqual({ kind: 'help' });
  });
});
