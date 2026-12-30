import { describe, expect, it } from 'vitest';

import { ON_SCREEN, SENDING, withdrawn } from '../staffed/helpers/index.js';
import { QUESTIONS, YES_TOO_EARLY, type Kind } from '../staffed/t06-spoken-support.js';
import type { Sign } from './start-of-speech-support.js';
import {
  REPORTS,
  TRACKERS,
  YES_COUNTS_MS,
  answersOf,
  atTheMoment,
  expectDoneOnce,
  expectNothingDone,
  playOut,
  sayAt,
  toTheMoment,
  type Said,
  type WaitingCall,
} from './waiting-question-support.js';

/*
 * How soon the words of a yes may come (docs/TEST_PLAN.md, T06; docs/FEATURES.md, section 6.5). The
 * platform can report late that a caller began to speak, or report a second sound for a yes that was
 * begun before the question was over. Either looks like a yes begun in time whose words came quickly.
 * So a yes counts only when its words come 2,520 ms and 600 ms for each word after the guard window:
 * from 3,120 ms for "yes". This assumes that the platform needs no longer than that from the beginning
 * of an utterance to its words. A yes for which it needs longer is not told apart here. A real yes that
 * is quicker sends nothing either, and the question is read again. Times count from the end of the
 * guard window after the whole message: the platform does not report the question by itself here.
 */

/** What the call says to a yes that counts. */
const DONE: Readonly<Record<Kind, readonly string[]>> = {
  draft: [SENDING, ON_SCREEN],
  withdrawal: [withdrawn('instant coffee', 'Two packets are on the register.')],
};

const CASES = (['draft', 'withdrawal'] as const).flatMap((kind) =>
  TRACKERS.flatMap((tracker) => REPORTS.map((report) => ({ kind, tracker, report }))),
);

/** The yes does nothing, now or in the second after it, and the question is asked again. */
async function expectDoesNotCount(call: WaitingCall, said: Said): Promise<void> {
  const earlier = answersOf(call).length;
  expect(await sayAt(call, said)).toEqual([YES_TOO_EARLY[call.kind], QUESTIONS[call.kind]]);
  expect(answersOf(call).slice(earlier)).toEqual(['yes: start-unknown']);
  expectNothingDone(call, 'the yes');
  await call.world.pass(1_000);
  expectNothingDone(call, 'a second later');
}

describe.each(CASES)(
  '[T06] a yes to a waiting $kind on a call with the $tracker tracker, its beginning reported by $report',
  ({ kind, tracker, report }) => {
    const reportAt = (at: number): { sign: Sign; at: number } => ({ sign: report, at });

    it('[T06] a yes begun in the guard window with no report of it, and a second sound reported 400 ms after the window: whenever its words come before 3,120 ms, nothing comes of it, and the question comes again', async () => {
      for (const wordsAt of [450, 600, 1_500, YES_COUNTS_MS - 1]) {
        const call = await atTheMoment(tracker, kind);
        await expectDoesNotCount(call, { signs: [reportAt(400)], wordsAt });
      }
    });

    it('[T06] a yes begun before the question was over and reported late, with its words half a second after the report: nothing comes of it, and the question comes again', async () => {
      for (const at of [400, 900, 1_500, 2_500]) {
        const call = await atTheMoment(tracker, kind);
        await expectDoesNotCount(call, { signs: [reportAt(at)], wordsAt: at + 500 });
      }
    });

    it.each([
      { text: 'Yes.', countsFrom: 3_120 },
      { text: 'Yes, go ahead.', countsFrom: 4_320 },
    ])(
      '[T06] "$text" does nothing with its words 1 ms before $countsFrom ms after the guard window, and counts once with its words then',
      async ({ text, countsFrom }) => {
        for (const at of [300, countsFrom - 700]) {
          const soon = await atTheMoment(tracker, kind);
          const signs = [reportAt(at)];
          await expectDoesNotCount(soon, { text, signs, wordsAt: countsFrom - 1 });

          const then = await atTheMoment(tracker, kind);
          expect(await sayAt(then, { text, signs, wordsAt: countsFrom })).toEqual(DONE[kind]);
          expect(answersOf(then).at(-1)).toBe('yes: consented');
          expectDoneOnce(then);
        }
      },
    );

    it('[T06] a quick real yes, begun 700 ms after the guard window with its word 1.6 s later, does nothing; a yes after the new reading that comes late enough does it exactly once', async () => {
      const call = await atTheMoment(tracker, kind);
      const { world, party } = call;
      expect(await sayAt(call, { signs: [reportAt(700)], wordsAt: 2_300 })).toEqual([
        YES_TOO_EARLY[kind],
        QUESTIONS[kind],
      ]);
      expectNothingDone(call, 'the quick yes');
      await toTheMoment(call);
      expectNothingDone(call, 'the new reading');
      const signs = [reportAt(2_500)];
      expect(await sayAt(call, { signs, wordsAt: 3_300 })).toEqual(DONE[kind]);
      expectDoneOnce(call);
      await playOut(call);
      await world.pass(3_000);
      party.caller.heard();
      expectDoneOnce(call);
    });
  },
);
