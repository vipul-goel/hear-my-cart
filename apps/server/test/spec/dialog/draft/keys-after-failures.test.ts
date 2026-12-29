import { describe, expect, it } from 'vitest';

import type { FakeIntentStep } from '../../../../src/ai/index.js';
import {
  CANNOT_CONFIRM,
  HELP_WITH_YES,
  NOT_COUNTED,
  SAY_YES_OR_NO,
  TOTAL_QUESTION,
  answerWith,
  asking,
  titledSettings,
  type Kind,
  type Mode,
  type QuestionCall,
  type Setting,
  type Tracker,
} from './spoken-consent-support.js';

/*
 * When a question that waits for its answer has its keys (docs/FEATURES.md, sections 6.5 and 6.8;
 * docs/TEST_PLAN.md, T06 and T12). After the first answer that came to nothing it comes again alone.
 * From the second in a row on it ends with " Say yes or no, or press 1 for yes, 2 for no." A turn that
 * the call understood sets this back. It is the same with every playback tracker, also with the one
 * that never knows whether a line has finished.
 */

const settingsOf = (...trackers: readonly Tracker[]): readonly Setting[] =>
  (['draft', 'withdrawal'] as const satisfies readonly Kind[]).flatMap((kind) =>
    (['staffed', 'solo'] as const satisfies readonly Mode[]).flatMap((mode) =>
      trackers.map((tracker) => ({ kind, mode, tracker })),
    ),
  );

const CANNOT_HELP = "I can't help with that.";
const DID_NOT_CATCH = "Sorry, I didn't catch that.";
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';

/** Words the call cannot take up as an answer, and the line for them. */
interface Failure {
  readonly title: string;
  readonly words: string;
  readonly line: string;
  readonly reply?: FakeIntentStep;
}
const CANNOT_DO: Failure = {
  title: 'something the call cannot do',
  words: 'Sing me a song.',
  line: CANNOT_HELP,
  reply: answerWith({ kind: 'unsupported' }),
};
const MODEL_DOWN: Failure = {
  title: 'words the model fails on',
  words: 'It is out of reach.',
  line: DID_NOT_CATCH,
  reply: { kind: 'failure', failure: 'unavailable' },
};
const ONLY_LISTENS: Failure = {
  title: 'a word that only shows that the caller listens',
  words: 'Okay.',
  line: SAY_YES_OR_NO,
};
const PAIRS = [
  [ONLY_LISTENS, ONLY_LISTENS],
  [CANNOT_DO, MODEL_DOWN],
  [MODEL_DOWN, ONLY_LISTENS],
  [MODEL_DOWN, MODEL_DOWN],
].map(([first, second]) => {
  if (first === undefined || second === undefined) throw new Error('A pair has two.');
  return [`${first.title}, then ${second.title}`, first, second] as const;
});

/**
 * The question was heard out. The caller says this, and the call answers with these lines. Where the
 * call cannot tell that the question was over, "repeat" may have cut it off, and the reading waits
 * until the caller has been quiet for a moment.
 */
async function saidTo(call: QuestionCall, words: string): Promise<string[]> {
  await call.hearOut();
  call.heard();
  await call.answer(words);
  await call.pass(0);
  if (call.player.unheard().length === 0) await call.pass(2_000);
  return call.heard();
}

async function fails(call: QuestionCall, { words, reply }: Failure): Promise<string[]> {
  if (reply !== undefined) call.reply(words, reply);
  return saidTo(call, words);
}

describe.each(titledSettings(settingsOf('event', 'scripted', 'fail-closed')))(
  '[T06][T12] %s',
  (_title, setting) => {
    it.each(PAIRS)(
      '[T06][T12] %s: the question alone the first time, and with its keys the second time and every time after it',
      async (_pair, first, second) => {
        const call = await asking(setting);
        expect(await fails(call, first), 'the first').toEqual([first.line, call.question]);
        expect(await fails(call, second), 'the second').toEqual([second.line, call.withKeys]);
        expect(await fails(call, first), 'the third').toEqual([first.line, call.withKeys]);
        call.expectNothing();
      },
    );

    it.each([
      ['an answer about the bill', TOTAL_QUESTION, TOTAL],
      ['help', 'Help.', HELP_WITH_YES],
    ] as const)(
      '[T06][T12] %s between two failures sets the count back, whether one or two came before it',
      async (_what, words, line) => {
        const call = await asking(setting);
        await fails(call, ONLY_LISTENS);
        expect(await saidTo(call, words), 'after one').toEqual([line, call.question]);
        expect(await fails(call, ONLY_LISTENS), 'the first again').toEqual([
          SAY_YES_OR_NO,
          call.question,
        ]);
        expect(await fails(call, ONLY_LISTENS), 'the second').toEqual([
          SAY_YES_OR_NO,
          call.withKeys,
        ]);
        expect(await saidTo(call, words), 'after two').toEqual([line, call.question]);
        call.expectNothing();
      },
    );

    it('[T06][T12] "Repeat." is no failure and does not set the count back: the question comes as the failures before it have it', async () => {
      const call = await asking(setting);
      expect(await saidTo(call, 'Repeat.'), 'with no failure').toEqual([call.question]);
      expect(await fails(call, ONLY_LISTENS)).toEqual([SAY_YES_OR_NO, call.question]);
      expect(await saidTo(call, 'Repeat.'), 'after one').toEqual([call.question]);
      expect(await fails(call, ONLY_LISTENS)).toEqual([SAY_YES_OR_NO, call.withKeys]);
      expect(await saidTo(call, 'Repeat.'), 'after two').toEqual([call.withKeys]);
      call.expectNothing();
    });

    it('[T06][T12] a yes over the question is a failed answer like any other', async () => {
      const call = await asking(setting);
      await call.player.startPlaying({ pass: call.pass });
      await call.player.cutByVoice('Yes.', { pass: call.pass });
      await call.pass(0);
      expect(call.heard(), 'the first').toEqual([NOT_COUNTED[setting.kind], call.question]);
      expect(await fails(call, ONLY_LISTENS), 'the second').toEqual([SAY_YES_OR_NO, call.withKeys]);
      call.expectNothing();
    });
  },
);

describe.each(titledSettings(settingsOf('fail-closed')))('[T06][T12] %s', (_title, setting) => {
  it('[T06][T12] a yes that the call cannot count is a failed answer, before other words and after them', async () => {
    const yesFirst = await asking(setting);
    expect(await saidTo(yesFirst, 'Yes.')).toEqual([
      CANNOT_CONFIRM[setting.kind],
      yesFirst.question,
    ]);
    expect(await fails(yesFirst, MODEL_DOWN)).toEqual([DID_NOT_CATCH, yesFirst.withKeys]);
    yesFirst.expectNothing();

    const yesSecond = await asking(setting);
    expect(await fails(yesSecond, MODEL_DOWN)).toEqual([DID_NOT_CATCH, yesSecond.question]);
    expect(await saidTo(yesSecond, 'Yes.')).toEqual([
      CANNOT_CONFIRM[setting.kind],
      yesSecond.withKeys,
    ]);
    yesSecond.expectNothing();
  });

  it('[T06][T12] a silence that has the question read again is no failure: the next one is still the first', async () => {
    const call = await asking(setting);
    await call.silence(16_000);
    const own = call.heard();
    expect(own.length, 'the call read it again').toBeGreaterThan(0);
    expect(own.filter((line) => line !== CANNOT_CONFIRM[setting.kind])).toEqual(
      own.filter((line) => line === call.question),
    );
    expect(await fails(call, ONLY_LISTENS)).toEqual([SAY_YES_OR_NO, call.question]);
    expect(await fails(call, ONLY_LISTENS)).toEqual([SAY_YES_OR_NO, call.withKeys]);
    call.expectNothing();
  });
});
