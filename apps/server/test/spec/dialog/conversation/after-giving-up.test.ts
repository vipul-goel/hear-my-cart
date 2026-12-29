import { describe, expect, it } from 'vitest';

import {
  CANNOT_CONFIRM,
  REFUSED,
  STILL_CANNOT_TELL,
  TOTAL_QUESTION,
  answerWith,
  askingInVain,
  titledSettings,
  type Kind,
  type Mode,
  type QuestionCall,
  type Setting,
  type Tracker,
} from '../draft/spoken-consent-support.js';

/*
 * Words the call could not take up once it has said that it still cannot tell whether the caller heard
 * the whole question (docs/FEATURES.md, sections 6.1, 6.5 and 6.8; docs/TEST_PLAN.md, T06 and T12).
 * From then on it reads the question no more by itself, so the line for those words is all the caller
 * hears.
 *
 * - The first failure in a row for that question gets the line of a call with nothing waiting, which
 *   names no key.
 * - From the second in a row on, and always after two questions back, the line ends with what can be
 *   said and pressed about what waits. Failures from before the call gave up count.
 * - Nothing is read by itself there, a yes and a 1 send nothing, and what the line names does what the
 *   line says.
 *
 * With the tracker that never knows whether a line has finished a call comes here after three yeses. An
 * answer about the bill then sets the count back, so the next failure is the first.
 */

const FIRST = {
  notCaught: "Sorry, I didn't catch that. Please say it again.",
  cannotHelp: "I can't help with that. Say help to hear what you can ask.",
} as const;
const AFTER_IT = {
  notCaught: "Sorry, I didn't catch that.",
  cannotHelp: "I can't help with that.",
  keypad: 'You can use the keypad instead.',
} as const;
/** What the line ends with, by what waits. */
const WAYS_ON: Readonly<Record<Kind, string>> = {
  draft: ' Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.',
  withdrawal:
    ' Say repeat or press 7 to hear the offer again, or say no or press 2 to keep your request.',
};
/** The same for a request while the bill cannot be checked. */
const TRY_AGAIN = ' Say repeat or press 7 to try again, or say no or press 2 to cancel it.';

const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
/** The answer to words about the bill while it cannot be checked. */
const CANNOT_CHECK = 'I cannot check the bill right now.';

/** The model fails on these words, and these ask for something the call cannot do. */
const NOT_CAUGHT = 'It is out of reach.';
const CANNOT_DO = 'Sing me a song.';
const FAILURES = [
  ['words the model fails on', NOT_CAUGHT, 'notCaught'],
  ['something the call cannot do', CANNOT_DO, 'cannotHelp'],
] as const;

/** The model does not know which item is meant: the call asks back, and the second time it does not. */
const ABOUT_TEA: Readonly<Record<Kind, string>> = {
  draft: 'Remove the tea.',
  withdrawal: 'How much is the tea?',
};
const DO_YOU_MEAN_TEA = 'Do you mean tea?';

const settingsOf = (...trackers: readonly Tracker[]): readonly Setting[] =>
  (['draft', 'withdrawal'] as const satisfies readonly Kind[]).flatMap((kind) =>
    (['staffed', 'solo'] as const satisfies readonly Mode[]).flatMap((mode) =>
      trackers.map((tracker) => ({ kind, mode, tracker })),
    ),
  );
const CANNOT_TELL = settingsOf('fail-closed');
/** The second one goes by the platform's events, and loses each end here to a platform error. */
const BOTH = settingsOf('fail-closed', 'event');

function script(call: QuestionCall): QuestionCall {
  call.reply(NOT_CAUGHT, { kind: 'failure', failure: 'unavailable' });
  call.reply(CANNOT_DO, answerWith({ kind: 'unsupported' }));
  call.reply(ABOUT_TEA[call.kind], answerWith({ kind: 'clarify' }));
  return call;
}

/** The call gave up after three yeses: more than one answer in a row has come to nothing. */
const afterYeses = async (setting: Setting): Promise<QuestionCall> =>
  script(await askingInVain(setting));

/** Everything is heard out, in sentences of a second at most: the question waits for 45 in all. */
async function hearOutQuickly(call: QuestionCall): Promise<void> {
  await call.player.playOut({ pass: (ms) => call.pass(Math.min(ms, 1_000)) });
  await call.pass(0);
}

/**
 * The call gave up on the question, and then answered one about the bill, with nothing after the
 * answer: no answer in a row has failed.
 */
async function afterAnswer(setting: Setting): Promise<QuestionCall> {
  const call = await afterYeses(setting);
  expect(await says(call, TOTAL_QUESTION), 'the answer alone').toEqual([TOTAL]);
  return call;
}

async function says(call: QuestionCall, words: string): Promise<string[]> {
  if (call.player.unheard().length > 0) await hearOutQuickly(call);
  call.heard();
  await call.answer(words);
  await call.pass(0);
  return call.heard();
}

async function loseBill(call: QuestionCall): Promise<void> {
  call.fakes.register.setAvailability('stale');
  await call.pass(500);
  await hearOutQuickly(call);
  call.heard();
}

describe.each(titledSettings(CANNOT_TELL))(
  '[T06][T12] %s, given up, and then an answer',
  (_title, setting) => {
    const wayOn = WAYS_ON[setting.kind];

    it.each(FAILURES)(
      '[T06][T12] %s: the line with no key the first time, and with the ways to go on the second and the third',
      async (_what, words, line) => {
        const call = await afterAnswer(setting);
        expect(await says(call, words), 'the first').toEqual([FIRST[line]]);
        expect(await says(call, words), 'the second').toEqual([`${AFTER_IT[line]}${wayOn}`]);
        expect(await says(call, words), 'the third').toEqual([`${AFTER_IT[line]}${wayOn}`]);
        call.expectNothing();
      },
    );

    it('[T06][T12] two failures of different kinds are two in a row', async () => {
      const call = await afterAnswer(setting);
      expect(await says(call, NOT_CAUGHT)).toEqual([FIRST.notCaught]);
      expect(await says(call, CANNOT_DO)).toEqual([`${AFTER_IT.cannotHelp}${wayOn}`]);
      call.expectNothing();
    });

    it('[T06][T12] a yes there is one failure, not two: the question that "repeat" brings has no keys, and words in vain after the yes are the second failure', async () => {
      const call = await afterAnswer(setting);
      expect(await says(call, 'Yes.')).toEqual([STILL_CANNOT_TELL[setting.kind]]);
      expect(await says(call, 'Repeat.')).toEqual([CANNOT_CONFIRM[setting.kind], call.question]);
      call.expectNothing();

      const other = await afterAnswer(setting);
      expect(await says(other, 'Yes.')).toEqual([STILL_CANNOT_TELL[setting.kind]]);
      expect(await says(other, NOT_CAUGHT)).toEqual([`${AFTER_IT.notCaught}${wayOn}`]);
      other.expectNothing();
    });

    it('[T06][T12] one failure is counted once: the question that "repeat" brings after it has no keys, and after two it has them', async () => {
      const once = await afterAnswer(setting);
      await says(once, NOT_CAUGHT);
      expect(await says(once, 'Repeat.')).toEqual([CANNOT_CONFIRM[setting.kind], once.question]);
      once.expectNothing();

      const twice = await afterAnswer(setting);
      await says(twice, NOT_CAUGHT);
      await says(twice, NOT_CAUGHT);
      expect(await says(twice, 'Repeat.')).toEqual([CANNOT_CONFIRM[setting.kind], twice.withKeys]);
      twice.expectNothing();
    });

    it('[T06][T12] after two questions back the line has the ways to go on, though nothing failed before', async () => {
      const call = await afterAnswer(setting);
      const words = ABOUT_TEA[setting.kind];
      expect(await says(call, words), 'the first').toEqual([DO_YOU_MEAN_TEA]);
      expect(await says(call, words), 'the second').toEqual([`${AFTER_IT.keypad}${wayOn}`]);
      call.expectNothing();
    });

    it('[T06][T12] while the bill cannot be checked, a request can be tried again, and an offer heard again', async () => {
      const call = await afterAnswer(setting);
      await loseBill(call);
      const end = setting.kind === 'draft' ? TRY_AGAIN : wayOn;
      expect(await says(call, NOT_CAUGHT), 'the first').toEqual([FIRST.notCaught]);
      expect(await says(call, NOT_CAUGHT), 'the second').toEqual([`${AFTER_IT.notCaught}${end}`]);
      expect(await says(call, CANNOT_DO), 'the third').toEqual([`${AFTER_IT.cannotHelp}${end}`]);
      call.expectNothing();
    });

    it('[T06][T12] after one question back and the loss of the bill, the same words get only the line that the bill cannot be checked: no second question back, no question and no keys follow, and nothing is sent', async () => {
      const call = await afterAnswer(setting);
      const words = ABOUT_TEA[setting.kind];
      expect(await says(call, words), 'while the bill can be checked').toEqual([DO_YOU_MEAN_TEA]);
      await loseBill(call);
      expect(await says(call, words), 'the same words').toEqual([CANNOT_CHECK]);
      expect(call.gate(), 'it still waits').toBe('reading');
      await call.silence(3_000);
      expect(call.heard(), 'what follows by itself').toEqual([]);
      call.expectNothing();
    });

    it('[T06] nothing is read by itself after such a line, neither the first nor the second, and a long silence sends nothing', async () => {
      const call = await afterAnswer(setting);
      for (const time of ['first', 'second']) {
        expect(await says(call, NOT_CAUGHT), time).toHaveLength(1);
        await call.silence(3_000);
        expect(call.heard(), `after the ${time}`).toEqual([]);
      }
      expect(call.gate(), 'it still waits').toBe('reading');
      await call.silence(70_000);
      expect(call.heard().filter((line) => line.includes(call.question))).toEqual([]);
      call.expectNothing('a long silence');
    });
  },
);

describe.each(titledSettings(BOTH))('[T06][T12] %s, given up after yeses', (_title, setting) => {
  const wayOn = WAYS_ON[setting.kind];

  it.each(FAILURES)(
    '[T06][T12] the answers in vain from before count: %s gets the line with the ways to go on at once',
    async (_what, words, line) => {
      const call = await afterYeses(setting);
      expect(await says(call, words)).toEqual([`${AFTER_IT[line]}${wayOn}`]);
      call.expectNothing();
    },
  );

  it('[T06][T12] an answer about the bill sets the count back: the next failure is the first, and the one after it the second', async () => {
    const call = await afterYeses(setting);
    expect(await says(call, TOTAL_QUESTION), 'the answer alone').toEqual([TOTAL]);
    expect(await says(call, NOT_CAUGHT), 'the first').toEqual([FIRST.notCaught]);
    expect(await says(call, NOT_CAUGHT), 'the second').toEqual([`${AFTER_IT.notCaught}${wayOn}`]);
    call.expectNothing();
  });

  it('[T06] a yes after the line sends nothing, and the call says again that it still cannot tell', async () => {
    const call = await afterYeses(setting);
    await says(call, NOT_CAUGHT);
    expect(await says(call, 'Yes.')).toEqual([STILL_CANNOT_TELL[setting.kind]]);
    await call.silence(3_000);
    call.expectNothing('a yes');
  });

  it('[T06] a 1 after the line sends nothing, then or later: it has the question read', async () => {
    const call = await afterYeses(setting);
    await says(call, NOT_CAUGHT);
    await hearOutQuickly(call);
    await call.press('1');
    expect(call.heard()).toEqual([CANNOT_CONFIRM[setting.kind], call.withKeys]);
    call.expectNothing('a 1, at once');
    await call.silence(3_000);
    call.expectNothing('a 1');
  });

  it.each([
    ['"no"', (call: QuestionCall) => call.speak('No.')],
    ['2', (call: QuestionCall) => call.press('2')],
  ] as const)('[T06] the %s that the line names ends what waits', async (_what, act) => {
    const call = await afterYeses(setting);
    expect(await says(call, NOT_CAUGHT)).toEqual([`${AFTER_IT.notCaught}${wayOn}`]);
    await hearOutQuickly(call);
    const asked = call.asked.length;
    await act(call);
    expect(call.heard()).toEqual([REFUSED[setting.kind]]);
    expect(call.gate()).toBe('none');
    expect(call.asked.length - asked, 'questions to the model').toBe(0);
    call.expectNothing();
  });

  it.each([
    ['"repeat"', (call: QuestionCall) => call.speak('Repeat.')],
    ['7', (call: QuestionCall) => call.press('7')],
  ] as const)(
    '[T06] the %s that the line names has the question read, and only a yes to a reading that is known to have finished counts',
    async (_what, act) => {
      const call = await afterYeses(setting);
      expect(await says(call, NOT_CAUGHT)).toEqual([`${AFTER_IT.notCaught}${wayOn}`]);
      await hearOutQuickly(call);
      const asked = call.asked.length;
      await act(call);
      expect(call.heard()).toEqual([CANNOT_CONFIRM[setting.kind], call.withKeys]);
      expect(call.asked.length - asked, 'questions to the model').toBe(0);
      call.expectNothing('the reading');
      if (call.knowsNoEnd) {
        await says(call, 'Yes.');
        await call.silence(2_000);
        call.expectNothing('a yes to a reading whose end is not known');
        return;
      }
      await call.untilArmed();
      await call.answer('Yes.');
      await call.silence(2_000);
      call.expectOnce();
    },
  );
});
