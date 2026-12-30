import { describe, expect, it } from 'vitest';

import { ON_SCREEN, SENDING, plainAnswer, withdrawn } from '../staffed/helpers/index.js';
import {
  ASKS,
  KEYS_OF_ANSWER,
  NOT_COUNTED,
  QUESTIONS,
  YES_TOO_EARLY,
  asksAgain,
  type Kind,
} from '../staffed/t06-spoken-support.js';
import { expectModelNeverAsked } from './spoken-support.js';
import {
  GUARD_MS,
  SAY_AGAIN,
  SENTENCE,
  SENTENCE_COUNTS_MS,
  SIGN_NAMES,
  STARTS,
  TOTAL_QUESTION,
  expectNotLogged,
  inWait,
  linked,
  linkedWhileSpeaking,
} from './start-of-speech-support.js';
import {
  REPORTS,
  TRACKERS,
  YES_COUNTS_MS,
  answersOf,
  atTheMoment,
  expectDoneOnce,
  expectNothingDone,
  sayAt,
  toTheMoment,
  type WaitingCall,
} from './waiting-question-support.js';

/*
 * A final prompt with no word in it, as after a sound the platform cannot write down (docs/TEST_PLAN.md,
 * T06 and T15; docs/FEATURES.md, sections 6.5 and 8). It is not the end of anything the caller said. So
 * it does not show that the next words are new, however late it comes, and it takes no sign of speech
 * with it: the first sign before it is still the first sign of the words that follow. Nor do its own
 * time and its coming count as other words before a report. What the call says to it is as ever. Every
 * message comes over the signed relay socket at a time the test chooses.
 */

const WORDLESS = ['', '...'] as const;
const reports = REPORTS.map((sign) => [SIGN_NAMES[sign], sign] as const);

describe.each(STARTS.map(({ start, ...rest }) => [start, rest] as const))(
  '[T15] a final prompt with no word in it, on %s',
  (_start, { open, reportsFromMs }) => {
    it.each(WORDLESS.flatMap((text) => [2_520, 3_000, 20_000].map((at) => ({ text, at }))))(
      '[T15][F01] "$text" $at ms after the link, and then a question with no sign: the question is not taken as new, the model is given nothing, and one begun later is answered',
      async ({ text, at }) => {
        const call = await linked(open);
        await call.expectNotUsed({ text, wordsAt: at });
        await call.expectNotUsed({ text: TOTAL_QUESTION, wordsAt: at + 50 });
        expectModelNeverAsked(call.world);
        await call.expectLaterAnswered();
        await call.expectSilence({ askedAgain: 2 });
      },
    );

    it.each(WORDLESS)(
      '[T15][F01] "%s" two times, 2,520 ms after the link and later: the second is not taken as new either, and the model is given nothing',
      async (text) => {
        const call = await linked(open);
        await call.expectNotUsed({ text, wordsAt: 2_520 });
        await call.expectNotUsed({ text, wordsAt: 5_040 });
        expectModelNeverAsked(call.world);
        await call.expectLaterAnswered();
      },
    );

    describe.each(reports)('[T15] with %s', (_name, sign) => {
      it.each(WORDLESS)(
        '[T15][F01] a first sign in the guard window, "%s", then a second report 3 s after that and a sentence that comes late enough: the first sign is still the first, and the sentence is not used',
        async (text) => {
          for (const [emptyAt, wordsAt] of [
            [1_000, SENTENCE_COUNTS_MS],
            [2_600, SENTENCE_COUNTS_MS],
            [2_600, 20_000],
          ] as const) {
            const call = await linked(open);
            await call.expectNotUsed({
              text,
              wordsAt: emptyAt,
              signs: [{ sign, at: GUARD_MS - 200 }],
            });
            const again = [{ sign, at: emptyAt + 3_000 }];
            await call.expectNotUsed({ text: SENTENCE, wordsAt, signs: again });
            expectModelNeverAsked(call.world);
            await call.expectNextAnswered();
            expectNotLogged(call.world, SENTENCE);
          }
        },
      );

      it.each(WORDLESS)(
        '[T15][F01] "%s" 100 ms before a report that comes in time: it is no other words before the report, and the sentence after it is used',
        async (text) => {
          const call = await linked(open);
          await call.expectNotUsed({ text, wordsAt: reportsFromMs - 100 });
          const signs = [{ sign, at: reportsFromMs }];
          await call.expectUsed({ text: SENTENCE, wordsAt: SENTENCE_COUNTS_MS, signs });
          await call.expectSilence({ askedAgain: 1 });
        },
      );
    });
  },
);

describe.each(reports)(
  '[T15] a final prompt with no word in it at the link to a lane, with %s',
  (_name, sign) => {
    it.each(WORDLESS)(
      '[T15][T01][F01] the caller speaks as the cashier accepts, "%s" comes 2,600 ms after that, then a second report and a sentence: the sentence is not used, however late it comes',
      async (text) => {
        for (const wordsAt of [SENTENCE_COUNTS_MS, 20_000]) {
          const call = await linkedWhileSpeaking(await inWait());
          await call.expectNotUsed({ text, wordsAt: 2_600, openingMayWait: true });
          const signs = [{ sign, at: 5_200 }];
          await call.expectNotUsed({ text: SENTENCE, wordsAt, signs, openingMayWait: true });
          expectModelNeverAsked(call.world);
          await call.expectNextAnswered();
        }
      },
    );

    it.each(WORDLESS)(
      '[T15][T01][F01] the beginning is reported 300 ms after the accept, and "%s" comes before the sentence: the report still counts for the sentence, which is used',
      async (text) => {
        const call = await (await inWait()).link();
        await call.expectNotUsed({ text, wordsAt: 1_000, signs: [{ sign, at: GUARD_MS }] });
        await call.expectUsed({ text: SENTENCE, wordsAt: SENTENCE_COUNTS_MS });
      },
    );
  },
);

/** What the call says to a yes that counts. */
const DONE: Readonly<Record<Kind, readonly string[]>> = {
  draft: [SENDING, ON_SCREEN],
  withdrawal: [withdrawn('instant coffee', 'Two packets are on the register.')],
};

/**
 * A prompt with no word in it, so long from now, and what the call says to it, heard to its end. The
 * question comes again with it. Only where this is the first thing said since the link, as on the
 * calls here with the event tracker, is the caller just asked to say it again, and the reading that was
 * heard is still the last.
 */
async function wordless(
  call: WaitingCall,
  said: { readonly text: string; readonly wordsAt: number },
  signs: Parameters<typeof sayAt>[1]['signs'] = [],
): Promise<void> {
  if (call.tracker === 'scripted') {
    call.world.model.whenAsked(said.text, plainAnswer({ kind: 'unsupported' }));
  }
  const lines = await sayAt(call, { ...said, signs });
  if (call.tracker === 'event' && signs.length === 0) expect(lines).toEqual([SAY_AGAIN]);
  else expect(asksAgain(lines, call.kind)).toBe(true);
  expectNothingDone(call, 'a prompt with no word');
  await toTheMoment(call);
}

const QUESTION_CASES = (['draft', 'withdrawal'] as const).flatMap((kind) =>
  TRACKERS.flatMap((tracker) => WORDLESS.map((text) => ({ kind, tracker, text }))),
);

describe.each(QUESTION_CASES)(
  '[T06] "$text" as a final prompt while a $kind waits, on a call with the $tracker tracker',
  ({ kind, tracker, text }) => {
    /** The yes did nothing, was judged so, and the question came again, now with the keys or not. */
    function expectDidNothing(
      call: WaitingCall,
      lines: readonly string[],
      result: string,
      why = YES_TOO_EARLY[kind],
    ): void {
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe(why);
      expect([QUESTIONS[kind], ASKS[kind] + KEYS_OF_ANSWER]).toContain(lines[1]);
      expect(answersOf(call).at(-1)).toBe(result);
      expectNothingDone(call, 'the yes');
    }

    it('[T06] it comes 2,520 ms or more after the moment, the call has its say, and a yes with no sign follows: until 1 ms before its time after the new reading the yes does nothing, and at its time it counts once', async () => {
      for (const wordsAt of [2_520, 3_000]) {
        for (const yesAt of [400, YES_COUNTS_MS - 1]) {
          const call = await atTheMoment(tracker, kind);
          await wordless(call, { text, wordsAt });
          if (tracker === 'event') {
            // The caller was asked to say it again, and the question was not read since: its time has
            // long come, and another line stands between it and the yes.
            const said = await sayAt(call, { signs: [], wordsAt: yesAt });
            expectDidNothing(call, said, 'yes: not-last-said', NOT_COUNTED[kind]);
            await toTheMoment(call);
          }
          const said = await sayAt(call, { signs: [], wordsAt: yesAt });
          expectDidNothing(call, said, 'yes: start-unknown');
        }
        const call = await atTheMoment(tracker, kind);
        await wordless(call, { text, wordsAt });
        if (tracker === 'event') {
          // A silence brings the question again.
          await call.world.pass(5_000);
          expect(asksAgain(call.party.caller.heard(), kind)).toBe(true);
          await toTheMoment(call);
        }
        expect(await sayAt(call, { signs: [], wordsAt: YES_COUNTS_MS })).toEqual(DONE[kind]);
        expectDoneOnce(call);
      }
    });

    it.each(reports)(
      '[T06] %s, then the prompt with no word, the new reading, a second report in time and a yes that comes late enough: the first sign is still the first, and the yes does nothing',
      async (_name, sign) => {
        for (const wordsAt of [1_000, 2_600]) {
          const call = await atTheMoment(tracker, kind);
          await wordless(call, { text, wordsAt }, [{ sign, at: 400 }]);
          const late = await sayAt(call, { signs: [{ sign, at: 2_600 }], wordsAt: 3_300 });
          expectDidNothing(call, late, 'yes: began-early');
          await call.world.pass(1_000);
          expectNothingDone(call, 'a second later');
        }
      },
    );

    it.each(reports)(
      '[T06] the prompt with no word and no sign, the next reading of the question, and a yes reported in time by %s that comes late enough: it counts once',
      async (_name, sign) => {
        const call = await atTheMoment(tracker, kind);
        await wordless(call, { text, wordsAt: 1_000 });
        if (tracker === 'event') {
          // Something else was said after the question, so a silence brings it again first.
          await call.world.pass(5_000);
          expect(asksAgain(call.party.caller.heard(), kind)).toBe(true);
          await toTheMoment(call);
        }
        const said = await sayAt(call, { signs: [{ sign, at: 300 }], wordsAt: 3_120 });
        expect(said).toEqual(DONE[kind]);
        expectDoneOnce(call);
      },
    );
  },
);
