import { describe, expect, it } from 'vitest';

import type { FakeIntentStep } from '../../../../src/ai/index.js';
import {
  NOT_COUNTED,
  STILL_CANNOT_TELL,
  TOTAL_QUESTION,
  answerWith,
  asking,
  askingInVain,
  titledSettings,
  type Kind,
  type Mode,
  type QuestionCall,
  type Setting,
  type Tracker,
} from '../draft/spoken-consent-support.js';

/*
 * A question waits for its answer, and the call asks something back or offers the keypad in place of a
 * second question back (docs/FEATURES.md, sections 6.1, 6.5 and 6.8; docs/TEST_PLAN.md, T06 and T12).
 * The question that waits counts the failures in a row as the whole call does:
 *
 * - The offer of the keypad stands for two failures, so the question after it has its keys.
 * - A question back shows that the call understood, so the next failure is a first one.
 * - Neither changes whether the caller has asked for the keys.
 *
 * It is the same once the call reads the question no more by itself. The offer names the keys itself
 * there.
 */

const settingsOf = (...trackers: readonly Tracker[]): readonly Setting[] =>
  (['draft', 'withdrawal'] as const satisfies readonly Kind[]).flatMap((kind) =>
    (['staffed', 'solo'] as const satisfies readonly Mode[]).flatMap((mode) =>
      trackers.map((tracker) => ({ kind, mode, tracker })),
    ),
  );

const CANNOT_HELP = "I can't help with that.";
const DID_NOT_CATCH = "Sorry, I didn't catch that.";
const OFFERS_KEYPAD = 'You can use the keypad instead.';
const DO_YOU_MEAN_TEA = 'Do you mean tea?';
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';

const CANNOT_DO = 'Sing me a song.';
const NOT_CAUGHT = 'It is out of reach.';
const REPLIES: readonly (readonly [words: string, step: FakeIntentStep])[] = [
  [CANNOT_DO, answerWith({ kind: 'unsupported' })],
  [NOT_CAUGHT, { kind: 'failure', failure: 'unavailable' }],
];

/** The model does not know which item is meant: the call asks back. */
const ABOUT_TEA: Readonly<Record<Kind, string>> = {
  draft: 'Remove the tea.',
  withdrawal: 'How much is the tea?',
};

/** What a line ends with once the call reads the question no more by itself. */
const WAYS_ON: Readonly<Record<Kind, string>> = {
  draft: 'Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.',
  withdrawal:
    'Say repeat or press 7 to hear the offer again, or say no or press 2 to keep your request.',
};

function script(call: QuestionCall): QuestionCall {
  for (const [words, step] of REPLIES) call.reply(words, step);
  call.reply(ABOUT_TEA[call.kind], answerWith({ kind: 'clarify' }));
  return call;
}

/** For a call that reads the question many times: a request waits for its answer for 45 seconds. */
function quickly(call: QuestionCall): QuestionCall {
  call.sentenceMs = 1_000;
  return call;
}

/**
 * Everything said so far was heard out. The caller says this, and the call answers with these lines.
 * Where it cannot tell that the question was over, "repeat" may have cut it off, and the reading waits
 * until the caller has been quiet for a moment.
 */
async function says(call: QuestionCall, words: string): Promise<string[]> {
  await call.hearOut();
  call.heard();
  await call.answer(words);
  await call.pass(0);
  if (call.player.unheard().length === 0) await call.pass(2_000);
  return call.heard();
}

/** The call asks back. Where it knows no end, it can read the question again before it does. */
async function asksBack(call: QuestionCall): Promise<void> {
  expect((await says(call, ABOUT_TEA[call.kind])).at(-1), 'the question back').toBe(
    DO_YOU_MEAN_TEA,
  );
}

const asked = async (setting: Setting): Promise<QuestionCall> => script(await asking(setting));

/** The caller says nothing until the question comes again by itself. Gives its words. */
async function readByItself(call: QuestionCall): Promise<string | undefined> {
  await call.hearOut();
  call.heard();
  const readings = (): string[] =>
    call.lines().filter((line, index) => index >= from && line.includes(call.asks));
  const from = call.lines().length;
  for (let waited = 0; readings().length === 0 && waited < 20_000; waited += 100) {
    await call.silence(100);
  }
  return readings().at(0);
}

describe.each(titledSettings(settingsOf('event', 'scripted', 'fail-closed')))(
  '[T06][T12] %s: the keys after a question back',
  (_title, setting) => {
    it('[T06][T12] the offer of the keypad after two questions back: the question that follows it has its keys, though nothing failed before', async () => {
      const call = await asked(setting);
      await asksBack(call);
      expect((await says(call, ABOUT_TEA[setting.kind])).slice(-2)).toEqual([
        OFFERS_KEYPAD,
        call.withKeys,
      ]);
      call.expectNothing();
    });

    it('[T06][T12] after that offer the question keeps its keys for "repeat" and for the next failure, and loses them once the call has answered: the offer is no wish for the keys', async () => {
      const call = quickly(await asked(setting));
      await asksBack(call);
      await says(call, ABOUT_TEA[setting.kind]);
      expect((await says(call, 'Repeat.')).at(-1), '"repeat"').toBe(call.withKeys);
      expect(await says(call, CANNOT_DO), 'a failure').toEqual([CANNOT_HELP, call.withKeys]);
      expect(await says(call, TOTAL_QUESTION), 'an answer').toEqual([TOTAL, call.question]);
      expect(await says(call, NOT_CAUGHT), 'a first failure').toEqual([
        DID_NOT_CATCH,
        call.question,
      ]);
      expect(await says(call, CANNOT_DO), 'a second one').toEqual([CANNOT_HELP, call.withKeys]);
      call.expectNothing();
    });

    it('[T06][T12] a failure, a question back and a failure: the last one is a first one, without the keys, and the next is the second', async () => {
      const call = await asked(setting);
      expect(await says(call, CANNOT_DO)).toEqual([CANNOT_HELP, call.question]);
      await asksBack(call);
      expect(await says(call, NOT_CAUGHT)).toEqual([DID_NOT_CATCH, call.question]);
      expect(await says(call, CANNOT_DO)).toEqual([CANNOT_HELP, call.withKeys]);
      call.expectNothing();
    });

    it('[T06][T12] two failures and a question back: the question that comes again by itself has no keys', async () => {
      const call = await asked(setting);
      // Where no end is known, other words than a yes cut the question off, and three of them end the
      // readings. A yes that does not count is a failure and no interruption.
      expect((await says(call, call.knowsNoEnd ? 'Yes.' : CANNOT_DO)).at(-1)).toBe(call.question);
      expect(await says(call, NOT_CAUGHT)).toEqual([DID_NOT_CATCH, call.withKeys]);
      await asksBack(call);
      expect(await readByItself(call)).toBe(call.question);
      call.expectNothing();
    });

    it('[T06][T12] a question back does not take the keys away from a caller who asked for them, and neither does the offer of the keypad', async () => {
      const call = await asked(setting);
      expect((await says(call, 'Which keys?')).at(-1)).toBe(call.withKeys);
      await asksBack(call);
      expect(await readByItself(call), 'by itself').toBe(call.withKeys);

      const offered = await asked(setting);
      await says(offered, 'Which keys?');
      await asksBack(offered);
      await says(offered, ABOUT_TEA[setting.kind]);
      // Help sets the count of failures back, and the wish for the keys stays.
      expect((await says(offered, 'Help.')).at(-1), 'after the offer').toBe(offered.withKeys);
      call.expectNothing();
      offered.expectNothing();
    });
  },
);

describe.each(titledSettings(settingsOf('event', 'scripted')))(
  '[T06][T12] %s: an answer that does not count, after a question back',
  (_title, setting) => {
    it.each([
      ['a 1', (call: QuestionCall) => call.press('1')],
      [
        'a yes too soon after it, with no sign of its beginning',
        (call: QuestionCall) => call.words('Yes.'),
      ],
    ] as const)(
      '[T06][T12] a failure, a question back and then %s: a first failure again, so the question has no keys; one more, and it has them',
      async (_what, act) => {
        const call = await asked(setting);
        await says(call, CANNOT_DO);
        // Only what is heard out can be answered, and only the question back was said since.
        await call.untilArmed();
        await call.answer(ABOUT_TEA[setting.kind]);
        expect(call.heard().at(-1)).toBe(DO_YOU_MEAN_TEA);
        await act(call);
        await call.pass(0);
        expect(call.heard()).toEqual([NOT_COUNTED[setting.kind], call.question]);
        expect(await says(call, NOT_CAUGHT)).toEqual([DID_NOT_CATCH, call.withKeys]);
        call.expectNothing();
      },
    );
  },
);

describe.each(titledSettings(settingsOf('event', 'fail-closed')))(
  '[T06][T12] %s, given up after three yeses',
  (_title, setting) => {
    const givenUp = async (): Promise<QuestionCall> => quickly(script(await askingInVain(setting)));
    const firstFailure = `${DID_NOT_CATCH} Please say it again.`;
    const wayOn = WAYS_ON[setting.kind];

    it('[T06][T12] a question back sets the count to none: the next failure names no key, and the one after it the ways to go on', async () => {
      const call = await givenUp();
      expect(await says(call, ABOUT_TEA[setting.kind])).toEqual([DO_YOU_MEAN_TEA]);
      expect(await says(call, NOT_CAUGHT), 'the first').toEqual([firstFailure]);
      expect(await says(call, CANNOT_DO), 'the second').toEqual([`${CANNOT_HELP} ${wayOn}`]);
      call.expectNothing();
    });

    it('[T06][T12] a question back, and then "repeat": the question comes without its keys', async () => {
      const call = await givenUp();
      await asksBack(call);
      expect((await says(call, 'Repeat.')).at(-1)).toBe(call.question);
      call.expectNothing();
    });

    it('[T06][T12] the offer of the keypad names the ways to go on, and stands for two failures: so does the next failure, and "repeat" brings the question with its keys', async () => {
      const call = await givenUp();
      await asksBack(call);
      expect(await says(call, ABOUT_TEA[setting.kind])).toEqual([`${OFFERS_KEYPAD} ${wayOn}`]);
      expect(await says(call, NOT_CAUGHT)).toEqual([`${DID_NOT_CATCH} ${wayOn}`]);
      call.expectNothing();

      const other = await givenUp();
      await asksBack(other);
      await says(other, ABOUT_TEA[setting.kind]);
      expect((await says(other, 'Repeat.')).at(-1)).toBe(other.withKeys);
      other.expectNothing();
    });

    it('[T06][T12] an answer about the bill after that offer sets the count to none again', async () => {
      const call = await givenUp();
      await asksBack(call);
      await says(call, ABOUT_TEA[setting.kind]);
      expect(await says(call, TOTAL_QUESTION)).toEqual([TOTAL]);
      expect(await says(call, NOT_CAUGHT)).toEqual([firstFailure]);
      call.expectNothing();
    });

    it('[T06][T12] a question back and then a yes that nobody can count: one failure, not two, so "repeat" brings the question without its keys', async () => {
      const call = await givenUp();
      await asksBack(call);
      // Its word comes too soon after the question back, so it is no answer to that one.
      await call.hearOut();
      call.heard();
      await call.words('Yes.');
      await call.pass(0);
      expect(call.heard().at(-1)).toBe(STILL_CANNOT_TELL[setting.kind]);
      expect((await says(call, 'Repeat.')).at(-1)).toBe(call.question);
      call.expectNothing();
    });
  },
);
