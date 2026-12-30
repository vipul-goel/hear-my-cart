import { describe, it } from 'vitest';

import {
  SENTENCE,
  STARTS,
  TOTAL_QUESTION,
  linked,
  type Sign,
  type Utterance,
} from './start-of-speech-support.js';

/*
 * The first words after the link, or after a demo has started (docs/TEST_PLAN.md, T15;
 * docs/FEATURES.md, section 9). A yes to a request counts by the time of its words alone. These words
 * do not: without a report, in time, that the caller began to speak they are asked for again, however
 * late they come. With one they are used, from 2,520 ms and 600 ms for each word after the moment of
 * the link on. The numbers are written out, so that another value in the server fails these tests.
 */

/** The sentence has seven words. */
const SENTENCE_COUNTS_MS = 6_720;
/** Words that come so long after the moment show that the next ones were begun after it. */
const HANDED_OVER_MS = 2_520;

const sentence = (wordsAt: number, ...signs: { sign: Sign; at: number }[]): Utterance => ({
  text: SENTENCE,
  wordsAt,
  signs,
});

describe.each(STARTS)('[T15] $start: the first words', ({ open, reportsFromMs }) => {
  it.each([SENTENCE_COUNTS_MS, 10_000, 30_000])(
    '[T15] with no report that the caller began, %i ms after the moment: they are asked for again, and with a report in time they are used',
    async (wordsAt) => {
      const without = await linked(open);
      await without.expectNotUsed(sentence(wordsAt));

      const withReport = await linked(open);
      await withReport.expectUsed(sentence(wordsAt, { sign: 'speaking', at: wordsAt - 2_000 }));
    },
  );

  it.each([2, 0])(
    '[T15] with a report %i ms before the words, long after the moment: they are asked for again',
    async (before) => {
      const wordsAt = 10_000;
      const call = await linked(open);
      await call.expectNotUsed(sentence(wordsAt, { sign: 'speaking', at: wordsAt - before }));
      await call.expectNextAnswered();
    },
  );

  it('[T15] with a report in time, one millisecond before their own time: asked for again; at that time: used', async () => {
    const report = { sign: 'speaking', at: 4_000 } as const;
    const early = await linked(open);
    await early.expectNotUsed(sentence(SENTENCE_COUNTS_MS - 1, report));
    const inTime = await linked(open);
    await inTime.expectUsed(sentence(SENTENCE_COUNTS_MS, report));
  });

  it('[T15] unused words show that the next ones were begun later from 2,520 ms after the moment on, and not a millisecond sooner', async () => {
    const sooner = await linked(open);
    await sooner.expectNotUsed(sentence(HANDED_OVER_MS - 1));
    await sooner.expectNotUsed({ text: TOTAL_QUESTION, wordsAt: HANDED_OVER_MS - 1 });
    const later = await linked(open);
    await later.expectNotUsed(sentence(HANDED_OVER_MS));
    await later.expectUsed({ text: TOTAL_QUESTION, wordsAt: HANDED_OVER_MS });
  });

  it('[T15] a report counts from its own first instant on, and not a millisecond sooner', async () => {
    // After words at the moment itself a report tells nothing for 2,520 ms, and else for 300 ms.
    const from = reportsFromMs === 300 ? 300 : HANDED_OVER_MS;
    const sooner = await linked(open);
    await sooner.expectNotUsed(sentence(8_000, { sign: 'speaking', at: from - 1 }));
    const later = await linked(open);
    await later.expectUsed(sentence(8_000, { sign: 'speaking', at: from }));
  });
});
