import type { Intent, IntentRef } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { FakeIntentStep, IntentContext } from '../../../../src/ai/index.js';
import {
  AFTER_WORDS_MS,
  CANNOT_CONFIRM,
  FIRST_START_MS,
  GUARD_MS,
  KEY_TOO_EARLY,
  NOT_COUNTED,
  REFUSED,
  SETTINGS,
  SPOKEN_MS,
  TOO_EARLY as YES_TOO_EARLY,
  answerWith,
  armed,
  asking,
  titledSettings,
  type Kind,
  type QuestionCall,
  type Setting,
} from './spoken-consent-support.js';

/*
 * A yes and a no when the call has asked a question back while a confirmation waits
 * (docs/FEATURES.md, sections 6.5 and 6.8; docs/TEST_PLAN.md, T06). The caller was asked about the
 * coffee, spoke of the tea instead, and the call asked "Do you mean tea?".
 *
 * A yes whose beginning was reported after that question was sent, and whose words came late enough,
 * answers it, and not the request that waits: what it completes is read back and needs a yes of its
 * own. Any other yes answers neither. A no ends the request that waits, and the caller hears which one
 * is gone.
 */

/**
 * How long after the question back the word of a yes with no sign of its beginning comes: up to 1 ms
 * before its time, which is 2,520 ms and 600 ms for its one word, and from that time on.
 */
const UNSIGNED_TOO_SOON_MS = [2_599, 2_600, 3_119] as const;
const UNSIGNED_IN_TIME_MS = [3_120, 4_900] as const;

const DO_YOU_MEAN_TEA = 'Do you mean tea?';
const TEA_READBACK =
  'Tea, 250 g box. The bill shows one box. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const TEA_PRICE = 'The line price of tea is one hundred sixty rupees, for one box.';
const COFFEE_CANCELLED = 'Your request for instant coffee was cancelled. Nothing was sent.';
const FEED_LOST = 'There is a connection problem. I cannot give current bill details right now.';

/**
 * What the caller says of the tea. With a request open no other can be asked for, so there the words
 * are a question about the bill.
 */
const ABOUT_TEA: Readonly<Record<Kind, string>> = {
  draft: 'Remove the tea.',
  withdrawal: 'How much is the tea?',
};

/** The line for a no right after the question back. */
const ENDED: Readonly<Record<Kind, string>> = {
  draft: COFFEE_CANCELLED,
  withdrawal: REFUSED.withdrawal,
};

/** Every setting, and the same calls with the tracker that never knows whether a line has ended. */
const EVERY_TRACKER: readonly Setting[] = [
  ...SETTINGS,
  ...SETTINGS.filter(({ tracker }) => tracker === 'scripted').map((setting) => ({
    ...setting,
    tracker: 'fail-closed' as const,
  })),
];

/** An answer of the model about the tea. */
const aboutTea =
  (intent: (ref: IntentRef) => Intent) =>
  ({ candidates }: IntentContext): FakeIntentStep => {
    const tea = candidates.find(({ label }) => /\btea\b/i.test(label));
    if (tea === undefined) throw new Error('No tea was among the items sent to the model.');
    return answerWith(intent(tea.ref));
  };

/** What the model makes of a yes to "Do you mean tea?": what the caller had asked for. */
const COMPLETED: Readonly<Record<Kind, (context: IntentContext) => FakeIntentStep>> = {
  draft: aboutTea((ref) => ({ kind: 'removeDraft', ref })),
  withdrawal: aboutTea((ref) => ({ kind: 'query', field: 'linePrice', ref })),
};

/** The question about the coffee was heard to its end, as far as the call can tell. */
async function heardOut(setting: Setting): Promise<QuestionCall> {
  if (setting.tracker !== 'fail-closed') return armed(setting);
  const call = await asking(setting);
  await call.hearOut();
  await call.pass(GUARD_MS);
  expect(call.gate()).toBe('reading');
  expect(call.heard()).toEqual([]);
  return call;
}

/** The model does not know what is meant, and the call asks back. */
function script(call: QuestionCall, delayMs = 0): void {
  call.reply(ABOUT_TEA[call.kind], answerWith({ kind: 'clarify' }, delayMs));
  call.reply('Yes.', COMPLETED[call.kind]);
}

/** After the question about the coffee was heard out, "Do you mean tea?" was sent just now. */
async function askedBack(setting: Setting): Promise<QuestionCall> {
  const call = await heardOut(setting);
  script(call);
  await call.answer(ABOUT_TEA[setting.kind]);
  expect(call.heard(), 'the question back').toEqual([DO_YOU_MEAN_TEA]);
  return call;
}

/**
 * The yes reached the model as the answer to the question back, and nothing was sent for it. A new
 * request is read back, after the line that the one before it is gone. After an answer about the bill
 * the question that still waits comes again.
 */
function expectAnsweredBack(call: QuestionCall): void {
  call.expectNothing('a yes to the question back');
  expect(call.heard()).toEqual(
    call.kind === 'draft' ? [COFFEE_CANCELLED, TEA_READBACK] : [TEA_PRICE, call.question],
  );
  expect(call.asked.filter((words) => words === 'Yes.')).toHaveLength(1);
}

/** The yes answered the question back, and brings nothing about later either. */
async function expectOnlyAnsweredBack(call: QuestionCall): Promise<void> {
  expectAnsweredBack(call);
  await call.silence(70_000);
  call.expectNothing('all the silence after it');
  expect(call.gate()).toBe('none');
}

/** The no ended what waits, with the line that says so, and brings nothing about later. */
async function expectEnded(call: QuestionCall, line: string): Promise<void> {
  expect(call.heard()).toEqual([line]);
  expect(call.gate()).toBe('none');
  expect(call.asked).not.toContain('No.');
  await call.press('1');
  await call.silence(20_000);
  call.expectNothing('a 1 and silence after it');
  expect(call.heard().join(' ')).not.toContain(call.asks);
}

/** A yes that was certainly begun late enough. */
const YES_AFTER: readonly (readonly [string, (call: QuestionCall) => Promise<void>])[] = [
  ['as soon as a beginning counts', (call) => call.answer('Yes.')],
  [
    'over it, cutting it off',
    async (call) => {
      await call.player.startPlaying({ pass: call.pass });
      await call.untilBeginningCounts('Yes.');
      await call.player.cutByVoice('Yes.', { pass: call.pass });
      await call.pass(0);
    },
  ],
];

/** The settings whose tracker never knows whether a line has ended. */
const KNOWS_NO_END = EVERY_TRACKER.filter(({ tracker }) => tracker === 'fail-closed');

// Where no end is ever known, the question about the coffee comes again by itself sooner than a
// beginning counts after the caller's words. So a yes is too late to answer the question back, and it
// sends nothing for the coffee either.
describe.each(titledSettings(KNOWS_NO_END))('[T06] %s: a yes to a question back', (_t, setting) => {
  it.each(YES_AFTER)(
    '[T06] %s answers neither: nothing is sent or withdrawn, then or later, and the model does not see it',
    async (_how, say) => {
      const call = await askedBack(setting);
      await say(call);
      call.expectNothing('a yes to the question back');
      const [again, why = '', last, ...more] = call.heard();
      expect([again, last, ...more]).toEqual([call.question, call.question]);
      // The reading that came by itself waits for its end, or it was cut off by the yes.
      expect([CANNOT_CONFIRM[setting.kind], YES_TOO_EARLY[setting.kind]]).toContain(why);
      await call.silence(70_000);
      call.expectNothing('all the silence after it');
      expect(call.asked).not.toContain('Yes.');
      expect(call.gate()).toBe('none');
    },
  );
});

describe.each(titledSettings())('[T06] %s: a yes to a question back', (_t, setting) => {
  it.each(YES_AFTER)(
    '[T06] %s answers that question and never the one heard before it: nothing is sent or withdrawn, then or later',
    async (_how, say) => {
      const call = await askedBack(setting);
      await say(call);
      await expectOnlyAnsweredBack(call);
    },
  );

  it('[T06] a yes to it is no failure: the question about the coffee, or what took its place, still comes without the keys', async () => {
    const call = await askedBack(setting);
    await call.answer('Yes.');
    call.heard();
    await call.words('Yes.');
    const said = call.heard();
    call.expectNothing();
    expect(said).toHaveLength(2);
    expect(said.at(-1)).toBe(setting.kind === 'draft' ? TEA_READBACK : call.question);
  });
});

describe.each(titledSettings(EVERY_TRACKER))(
  '[T06] %s: a yes to a question back, with the question before it cut off',
  (_t, setting) => {
    // That question comes again by itself sooner than a beginning counts after the caller's words. So
    // no yes in between certainly answers the question back, and one after it is too late for that.
    it.each([FIRST_START_MS, AFTER_WORDS_MS])(
      '[T06] a yes begun %i ms after it, while the question about the coffee was cut off and waits to be read again, sends nothing either, and answers neither',
      async (ms) => {
        const call = await asking(setting);
        script(call);
        await call.player.startPlaying({ pass: call.pass });
        await call.player.cutByVoice(ABOUT_TEA[setting.kind], { pass: call.pass });
        await call.pass(0);
        expect(call.heard()).toEqual([DO_YOU_MEAN_TEA]);
        await call.pass(ms);
        await call.speak('Yes.');
        call.expectNothing();
        expect(call.asked).not.toContain('Yes.');
        await call.silence(3_000);
        call.expectNothing();
      },
    );
  },
);

describe.each(titledSettings())('[T06] %s: a question back heard to its end', (_title, setting) => {
  it('[T06] a yes after it answers that question and never the one heard before it: nothing is sent or withdrawn, then or later', async () => {
    const call = await askedBack(setting);
    await call.hearOut();
    await call.answer('Yes.');
    await expectOnlyAnsweredBack(call);
  });

  it.each(UNSIGNED_IN_TIME_MS)(
    '[T06] a yes with no sign of its beginning, %i ms after it, answers that question and never the one heard before it: nothing is sent or withdrawn, then or later',
    async (ms) => {
      const call = await askedBack(setting);
      await call.pass(ms);
      await call.words('Yes.');
      await expectOnlyAnsweredBack(call);
    },
  );

  it.each(UNSIGNED_TOO_SOON_MS)(
    '[T06] a yes with no sign of its beginning, %i ms after it, answers neither question: nothing is sent, the model does not see it, and the question about the coffee comes again',
    async (ms) => {
      const call = await askedBack(setting);
      await call.pass(ms);
      await call.words('Yes.');
      call.expectNothing();
      expect(call.asked).not.toContain('Yes.');
      expect(call.heard()).toEqual([NOT_COUNTED[setting.kind], call.question]);
      await call.silence(2_000);
      call.expectNothing('a moment later');
      // A yes of its own to the question that was read again is needed, and is enough.
      await call.untilArmed();
      await call.answer('Yes.');
      await call.silence(2_000);
      call.expectOnce();
    },
  );

  it('[T06] a no after it ends what waits, with the line that says so, and the model does not see it', async () => {
    const call = await askedBack(setting);
    await call.hearOut();
    await call.answer('No.');
    await expectEnded(call, ENDED[setting.kind]);
  });
});

describe.each(titledSettings(KNOWS_NO_END))(
  '[T06] %s: a question back heard to its end',
  (_title, setting) => {
    /** The question about the coffee, which was spoken over, has come again by itself. */
    async function readAgain(): Promise<QuestionCall> {
      const call = await askedBack(setting);
      await call.hearOut();
      await call.pass(4_000);
      expect(call.heard()).toEqual([call.question]);
      return call;
    }

    it('[T06] the question about the coffee comes again, and a yes to that one is not taken for an answer to the question back, and sends nothing', async () => {
      const call = await readAgain();
      await call.hearOut();
      await call.answer('Yes.');
      call.expectNothing();
      expect(call.asked).not.toContain('Yes.');
      expect(call.heard().at(-1)).toBe(call.question);
      await call.silence(60_000);
      call.expectNothing('all the silence after it');
    });

    it('[T06] the question about the coffee comes again, and a no to that one gets the words of a 2', async () => {
      const call = await readAgain();
      await call.words('No.');
      await expectEnded(call, REFUSED[setting.kind]);
    });
  },
);

describe.each(titledSettings())('[T06] %s: after a yes to a question back', (_title, setting) => {
  it('[T06] what it completed needs a yes of its own, which counts once', async () => {
    const call = await askedBack(setting);
    await call.answer('Yes.');
    expectAnsweredBack(call);
    // The new request was read back, or the offer that still waits was read again after the price.
    await call.untilArmed();
    call.expectNothing('hearing the question that waits');
    await call.answer('Yes.');
    await call.silence(2_000);
    call.expectOnce();
    if (setting.kind === 'draft') {
      const tea = call.fakes.register.line('TEA');
      expect(call.fakes.requests.sent().at(-1), 'the tea, never the coffee').toMatchObject({
        lineId: tea?.lineId,
        kind: 'remove',
      });
    }
  });
});

/**
 * What the caller hears for a 1 that came while the call was not done with the caller's words: that
 * it did nothing, and the question about the coffee again, as a new reading.
 */
const oneHeld = (call: QuestionCall): string[] => [NOT_COUNTED[call.kind], call.question];

/** Far more than the silence after which the question is read again. */
const PATIENT_MS = 40_000;
/** For so long after the words nobody hears anything. Then the question is read again. */
const SILENCE_MS = 15_000;

/** When the model asks back at last, by where the new reading of the question about the coffee is. */
const LATE: readonly {
  readonly title: string;
  readonly answersAfterMs: number;
  /** Brings the new reading there. It was sent just now. */
  readonly until: (call: QuestionCall) => Promise<void>;
  readonly gate: 'reading' | 'armed';
}[] = [
  {
    title: 'before any of the new reading has played',
    answersAfterMs: SILENCE_MS + 200,
    until: () => Promise.resolve(),
    gate: 'reading',
  },
  {
    title: 'while the new reading plays',
    answersAfterMs: SILENCE_MS + 2_000,
    until: (call) => call.player.startPlaying({ pass: call.pass }),
    gate: 'reading',
  },
  {
    title: 'once the new reading was heard to its end',
    answersAfterMs: SILENCE_MS + 5_500,
    until: (call) => call.untilArmed(),
    gate: 'armed',
  },
];

describe.each(titledSettings())(
  '[T06] %s: the question was read again in a silence, and the model asks back only then',
  (_title, setting) => {
    describe.each(LATE.map((late) => [late.title, late] as const))(
      '[T06] %s',
      (_when, { answersAfterMs, until, gate }) => {
        /** "Do you mean tea?" was sent just now. */
        async function askedBackLate(): Promise<QuestionCall> {
          const call = await armed({ ...setting, modelTimeoutMs: PATIENT_MS });
          script(call, answersAfterMs);
          await call.answer(ABOUT_TEA[setting.kind]);
          const spokenAt = call.now();
          await call.pass(SILENCE_MS - 1_000);
          expect(call.heard(), 'while the words are with the model').toEqual([]);
          await call.pass(1_100);
          expect(call.heard(), 'the question again').toEqual([call.question]);
          await until(call);
          expect(call.gate(), 'where the new reading is').toBe(gate);
          await call.pass(spokenAt + answersAfterMs - 1 - call.now());
          expect(call.heard(), 'not yet').toEqual([]);
          expect(call.gate()).toBe(gate);
          await call.pass(1);
          expect(call.heard(), 'the question back').toEqual([DO_YOU_MEAN_TEA]);
          call.expectNothing();
          return call;
        }

        it('[T06] the first 1 after it does nothing, and neither does another before the question was heard again; one 1 after that does it once', async () => {
          const call = await askedBackLate();
          // The question is read four times here, and the request waits for 45 seconds in all.
          call.sentenceMs = 1_000;
          await call.untilArmed();
          await call.press('1');
          call.expectNothing('the first 1');
          expect(call.heard()).toEqual(oneHeld(call));
          // The new reading was sent, so the second 1 gets what a 1 over a reading always gets.
          await call.press('1');
          await call.pass(2_000);
          expect(call.heard(), 'for the second 1').toEqual(
            setting.tracker === 'event'
              ? [CANNOT_CONFIRM[setting.kind], call.question]
              : [KEY_TOO_EARLY[setting.kind]],
          );
          call.expectNothing('the second 1');
          await call.untilArmed();
          call.expectNothing('hearing the question again');
          await call.press('1');
          await call.silence(2_000);
          call.expectOnce();
        });

        it('[T06] a clear yes after it answers that question and never the one about the coffee', async () => {
          const call = await askedBackLate();
          await call.untilArmed();
          await call.answer('Yes.');
          await expectOnlyAnsweredBack(call);
        });

        it('[T06] a 7 reads the question about the coffee again and ends the wait: the first 1 after that does it once', async () => {
          const call = await askedBackLate();
          await call.untilArmed();
          await call.press('7');
          await call.pass(0);
          expect(call.heard()).toEqual([call.question]);
          call.expectNothing('a 7');
          await call.untilArmed();
          await call.press('1');
          await call.silence(2_000);
          call.expectOnce();
        });
      },
    );
  },
);

/** The platform reports a problem with what it was sent. */
const ERROR = ['error', { description: 'made up' }] as const;

/** A 7 after the question back was sent, and an error before the platform reports any cut. */
const SEVEN_AND_ERROR: readonly (readonly [string, (call: QuestionCall) => Promise<void>])[] = [
  ['before any of it has played', (call) => call.together(['dtmf', { digit: '7' }], ERROR)],
  [
    'while it plays, cutting it off',
    async (call) => {
      await call.player.startPlaying({ pass: call.pass });
      await call.cutWithKeyAndError('7', 'key');
    },
  ],
];

/** A 1 that comes before the new reading, the last line sent, was heard to its end. */
const TOO_EARLY: readonly (readonly [string, (call: QuestionCall) => Promise<void>])[] = [
  ['before any of it has played', (call) => call.press('1')],
  [
    'while the question back plays again',
    async (call) => {
      await call.player.startPlaying({ pass: call.pass });
      await call.player.cutWithKey('1', { pass: call.pass });
    },
  ],
  [
    'while the reading plays',
    async (call) => {
      // Every line before the reading is one short question.
      const before = call.player.unheard().length - 1;
      await call.player.startPlaying({ pass: call.pass, sentences: before });
      await call.player.cutWithKey('1', { pass: call.pass });
    },
  ],
  [
    'in the moment after it ends',
    async (call) => {
      await call.hearOut();
      await call.press('1');
    },
  ],
];

describe.each(titledSettings())(
  '[T06] %s: a platform error after a question back',
  (_title, setting) => {
    /**
     * With the tracker that judges from the platform's events, an error leaves it unknown whether the
     * question about the coffee was heard. Only a new reading of it can then be confirmed.
     */
    const errorTakesBackTheEnd = setting.tracker === 'event';

    /** The next 1 does nothing but bring that new reading, which is then heard to its end. */
    async function expectReadAgain(call: QuestionCall): Promise<void> {
      await call.press('1');
      call.expectNothing('a 1 after a question whose end is unknown');
      await call.pass(2_000);
      expect(call.heard()).toEqual([CANNOT_CONFIRM[setting.kind], call.question]);
      await call.untilArmed();
      call.expectNothing('hearing it again');
    }

    /** A 7 was pressed, and the error came before the new reading went out. */
    async function readAgainAfterError(
      play: (call: QuestionCall) => Promise<void>,
    ): Promise<QuestionCall> {
      const call = await askedBack(setting);
      await play(call);
      await call.together(['dtmf', { digit: '7' }], ERROR);
      return call;
    }

    /** The reading was the last line. Once it was heard, the first fresh 1 does it once. */
    async function expectFirstOneCounts(call: QuestionCall): Promise<void> {
      await call.untilArmed();
      expect(call.heard(), 'nothing after the reading').toEqual([]);
      call.expectNothing('hearing the reading');
      await call.press('1');
      await call.silence(2_000);
      call.expectOnce();
    }

    it.each(SEVEN_AND_ERROR)(
      '[T06] a 7 %s, and an error before the new reading goes out: the question back comes first and the reading last, and the first fresh 1 after it does it once',
      async (_when, sevenAndError) => {
        const call = await askedBack(setting);
        await sevenAndError(call);
        expect(call.heard()).toEqual([DO_YOU_MEAN_TEA, call.question]);
        await expectFirstOneCounts(call);
      },
    );

    it('[T06] a 7 while it plays, and an error once the cut was reported: only the reading follows, and the first fresh 1 after it does it once', async () => {
      const call = await askedBack(setting);
      await call.player.startPlaying({ pass: call.pass });
      await call.cutWithKeyAndError('7', 'interrupt');
      expect(call.heard()).toEqual([call.question]);
      await expectFirstOneCounts(call);
    });

    it('[T06] a 7 while it plays that does not cut it off, and an error before the new reading goes out: a 1 does nothing until a reading was certainly heard, and then does it once', async () => {
      const call = await readAgainAfterError((asked) =>
        asked.player.startPlaying({ pass: asked.pass }),
      );
      expect(call.heard()).toEqual([DO_YOU_MEAN_TEA, call.question]);
      if (setting.tracker === 'scripted') {
        await expectFirstOneCounts(call);
        return;
      }
      // Judged from the platform's events, speech with a key in it never counts as heard to its end.
      // Nor does what is played next, since the reading may only have come then. So the question is
      // read twice more.
      for (const reading of ['in the speech with the 7', 'after the first 1']) {
        await call.hearOut();
        await call.pass(3_000);
        expect(call.gate(), `the reading ${reading}`).toBe('reading');
        expect(call.heard(), 'nothing by itself').toEqual([]);
        await call.press('1');
        await call.pass(2_000);
        call.expectNothing(`a 1 after the reading ${reading}`);
        expect(call.heard()).toEqual([CANNOT_CONFIRM[setting.kind], call.question]);
      }
      await expectFirstOneCounts(call);
    });

    it.each(TOO_EARLY)(
      '[T06] a 7, an error, and a 1 %s: nothing is sent or withdrawn, then or in the silence after it',
      async (_when, early) => {
        const call = await readAgainAfterError(() => Promise.resolve());
        await early(call);
        call.expectNothing('a 1 before the reading was heard');
        await call.silence(2_000);
        call.expectNothing('a moment later');
      },
    );

    it('[T06] a 7 after the question back was heard to its end, and an error before the new reading goes out: the question back never comes after the reading', async () => {
      const call = await readAgainAfterError((asked) => asked.hearOut());
      const said = call.heard();
      expect(said.filter((line) => line !== DO_YOU_MEAN_TEA)).toEqual([call.question]);
      expect(said.at(-1)).toBe(call.question);
      await call.untilArmed();
      expect(call.heard(), 'nothing after the reading').toEqual([]);
      await call.press('1');
      await call.silence(2_000);
      call.expectOnce();
    });

    it('[T06] a 1 that does not count, and an error in the same instant, before its line goes out: the question back comes first and the new reading last, and the first fresh 1 after it does it once', async () => {
      const call = await askedBack(setting);
      await call.together(['dtmf', { digit: '1' }], ERROR);
      expect(call.heard()).toEqual([DO_YOU_MEAN_TEA, ...oneHeld(call)]);
      call.expectNothing('the first 1');
      await expectFirstOneCounts(call);
    });

    it('[T06] a 1 that does not count, and an error a moment later, when the question was sent again: it is read once more, the question back never comes after it, and the first fresh 1 after it does it once', async () => {
      const call = await askedBack(setting);
      await call.press('1');
      expect(call.heard()).toEqual(oneHeld(call));
      await call.pass(200);
      await call.together(ERROR);
      expect(call.heard(), 'the question alone').toEqual([call.question]);
      call.expectNothing('the first 1');
      await expectFirstOneCounts(call);
    });

    it('[T06] an error right after it, with nothing done since: it is said again, and the first 1 after it does nothing', async () => {
      const call = await askedBack(setting);
      await call.together(ERROR);
      expect(call.heard()).toEqual([DO_YOU_MEAN_TEA]);
      await call.untilArmed();
      if (errorTakesBackTheEnd) {
        await expectReadAgain(call);
        return;
      }
      await call.press('1');
      call.expectNothing('the first 1');
      await call.pass(2_000);
      expect(call.heard()).toEqual(oneHeld(call));
      call.expectNothing('the first 1, a moment later');
      await expectFirstOneCounts(call);
    });
  },
);

/** The ways a yes can come that is no certain answer to the question back. */
interface NoAnswer {
  readonly title: string;
  /** Starts with the question about the coffee heard out, and ends with the yes. */
  readonly act: (call: QuestionCall) => Promise<void>;
  /**
   * With the tracker that never knows an end, the question about the coffee was read again after the
   * question back and before the words of the yes. The end of that new reading is unknown, and the
   * call says so. In the other cases the caller's words about the tea cut the reading off, as far as
   * that tracker can tell, and it still waits to be read again: the yes came too early for it.
   */
  readonly readAgainBefore?: true;
}

/** The question back is sent, and then this. */
const sentThen =
  (act: (call: QuestionCall) => Promise<void>) =>
  async (call: QuestionCall): Promise<void> => {
    script(call);
    await call.answer(ABOUT_TEA[call.kind]);
    expect(call.heard()).toEqual([DO_YOU_MEAN_TEA]);
    await act(call);
  };

/**
 * The caller cuts an outcome off and hears the next question about the coffee to its end, sooner than
 * the outcome is said again. Every sentence is short until the test says otherwise. The result is the
 * outcome that is still to come.
 */
async function outcomeCutOff(call: QuestionCall): Promise<string> {
  const draft = call.kind === 'draft';
  const outcome = draft
    ? 'The cashier declined your request for instant coffee. Two packets are on the register.'
    : 'The cashier would like to check the item with you.';
  await call.press(draft ? '1' : '2');
  await call.hearOutcome();
  await call.pass(3_000);
  call.heard();
  const open = call.fakes.requests.sent().at(-1);
  if (open === undefined) throw new Error('No request was sent.');
  call.fakes.requests.update(
    open.requestId,
    draft ? { status: 'DECLINED', decision: 'declined' } : { status: 'DISCUSS' },
  );
  await call.pass(1_000);
  expect(call.heard()[0], 'the outcome, the first time').toBe(outcome);
  await call.player.startPlaying({ pass: call.pass });
  if (draft) {
    await call.player.cutBySound();
    await call.draftRead();
  } else {
    await call.player.cutWithKey('6', { pass: call.pass });
    expect(call.heard().at(-1), 'the offer again').toBe(call.question);
  }
  call.sentenceMs = 100;
  await call.hearOut();
  expect(call.heard(), 'nothing came while the question played').toEqual([]);
  return outcome;
}

const NO_ANSWER: readonly NoAnswer[] = [
  {
    title: 'begun before the question back was sent, with its words after it',
    readAgainBefore: true,
    act: async (call) => {
      script(call, 1_000);
      await call.answer(ABOUT_TEA[call.kind]);
      await call.pass(800);
      expect(call.lines()).not.toContain(DO_YOU_MEAN_TEA);
      await call.frame('callerSpeaking', { state: 'on' });
      await call.pass(SPOKEN_MS);
      await call.frame('callerSpeaking', { state: 'off' });
      await call.words('Yes.');
    },
  },
  {
    title: 'said while the words before it are still with the model',
    act: async (call) => {
      script(call, 3_000);
      await call.answer(ABOUT_TEA[call.kind]);
      await call.pass(FIRST_START_MS);
      await call.speak('Yes.');
      expect(call.lines()).not.toContain(DO_YOU_MEAN_TEA);
    },
  },
  { title: 'begun as the question back is sent', act: sentThen((call) => call.speak('Yes.')) },
  {
    title: 'begun just before a beginning counts',
    act: sentThen(async (call) => {
      await call.pass(FIRST_START_MS - 1);
      await call.speak('Yes.');
    }),
  },
  {
    title: 'whose beginning is reported so soon after the words before it that it can be theirs',
    readAgainBefore: true,
    act: sentThen(async (call) => {
      await call.pass(AFTER_WORDS_MS - 1);
      await call.speak('Yes.');
    }),
  },
  {
    title: 'with no sign of when it began',
    act: sentThen(async (call) => {
      await call.pass(FIRST_START_MS + SPOKEN_MS);
      await call.words('Yes.');
    }),
  },
  {
    title: 'whose beginning is reported together with its words',
    act: sentThen(async (call) => {
      await call.pass(FIRST_START_MS + SPOKEN_MS);
      await call.player.speak('Yes.', { pass: call.pass, reportedLate: true });
      await call.pass(0);
    }),
  },
  {
    title: 'after a line of its own that was sent since',
    readAgainBefore: true,
    act: async (call) => {
      // On a staffed call and with a tracker that never knows an end: the safety line. The bill of a
      // solo demo is always live, so there three errors of the platform in a row bring that line, or
      // an outcome that was cut off is said again.
      const again = call.mode === 'solo' && !call.knowsNoEnd ? await outcomeCutOff(call) : null;
      await sentThen(async () => {
        await call.hearOut();
        call.sentenceMs = Number.POSITIVE_INFINITY;
        if (call.mode === 'staffed') call.fakes.register.setAvailability('stale');
        else if (again === null) {
          for (let error = 0; error < 3; error += 1) {
            await call.frame('error', { description: 'made up' });
          }
        }
        await call.pass(2_000);
        call.fakes.register.setAvailability(null);
        await call.hearOut();
        // Where no end is ever known, the question about the coffee comes again by itself as well,
        // and once more after the errors, which may have hit it.
        const readings = !call.knowsNoEnd ? 0 : call.mode === 'staffed' ? 1 : 2;
        expect(call.heard(), 'one line').toEqual([
          ...Array.from({ length: readings }, () => call.question),
          again ?? FEED_LOST,
        ]);
        await call.answer('Yes.');
      })(call);
    },
  },
];

describe.each(titledSettings(EVERY_TRACKER))(
  '[T06] %s: a yes that does not answer the question back',
  (_title, setting) => {
    it.each(NO_ANSWER.map((way) => [way.title, way] as const))(
      '[T06] %s: nothing is sent, the model does not see it, and the question about the coffee comes again',
      async (_what, { act, readAgainBefore = false }) => {
        const call = await heardOut(setting);
        await act(call);
        call.expectNothing();
        expect(call.asked).not.toContain('Yes.');
        const unknownEnd = readAgainBefore ? CANNOT_CONFIRM : YES_TOO_EARLY;
        const why = call.knowsNoEnd ? unknownEnd : NOT_COUNTED;
        expect(call.heard().slice(-2)).toEqual([why[setting.kind], call.question]);
        await call.pass(4_000);
        expect(call.heard(), 'no late question back').not.toContain(DO_YOU_MEAN_TEA);
        call.expectNothing('a moment later');
      },
    );
  },
);

describe.each(titledSettings())('[T06] %s: silence after a question back', (_title, setting) => {
  it('[T06] the question about the coffee comes again by itself, and a yes to it then answers that one, once', async () => {
    const call = await askedBack(setting);
    await call.hearOut();
    await call.pass(7_000);
    expect(call.heard()).toEqual([call.question]);
    await call.untilArmed();
    await call.answer('Yes.');
    await call.silence(2_000);
    expect(call.asked, 'the model does not see it').not.toContain('Yes.');
    call.expectOnce();
  });
});

/** A no needs no known beginning. */
const SAY_NO: readonly (readonly [string, (call: QuestionCall) => Promise<void>])[] = [
  ['as soon as it was sent, with no sign of a beginning', (call) => call.words('No.')],
  [
    'over it, cutting it off',
    async (call) => {
      await call.player.startPlaying({ pass: call.pass });
      await call.player.cutByVoice('No.', { pass: call.pass });
      await call.pass(0);
    },
  ],
];

describe.each(titledSettings(EVERY_TRACKER))('[T06] %s: a no to a question back', (_t, setting) => {
  it.each(SAY_NO)(
    '[T06] %s ends what waits, with the line that says so, and the model does not see it',
    async (_how, say) => {
      const call = await askedBack(setting);
      await say(call);
      await expectEnded(call, ENDED[setting.kind]);
    },
  );

  it('[T06] drops the question back: the next words are not read as its answer', async () => {
    const call = await askedBack(setting);
    const answered: IntentContext[] = [];
    await call.words('No.');
    await call.hearOut();
    call.heard();
    // Two questions back in a row end in the line that offers the keypad. This one is a first.
    call.reply('The tea.', (context) => {
      answered.push(context);
      return answerWith({ kind: 'clarify' });
    });
    await call.answer('The tea.');
    expect(answered).toHaveLength(1);
    expect(call.heard()).toEqual([DO_YOU_MEAN_TEA]);
    expect(JSON.stringify(answered), 'what the model is told').not.toMatch(/do you mean/i);
    call.expectNothing();
  });

  it('[T06] after another line that was sent since, a no gets the words of a 2', async () => {
    const call = await heardOut(setting);
    script(call);
    await call.answer('Help.');
    await call.hearOut();
    await call.answer(ABOUT_TEA[setting.kind]);
    await call.hearOut();
    await call.answer('Help.');
    await call.hearOut();
    call.heard();
    await call.words('No.');
    expect(call.heard()).toEqual([REFUSED[setting.kind]]);
    expect(call.gate()).toBe('none');
    call.expectNothing();
  });
});

describe.each(titledSettings(EVERY_TRACKER.filter(({ kind }) => kind === 'draft')))(
  '[T06] %s: a no to a question back while the bill cannot be checked',
  (_title, setting) => {
    it('[T06] in the moment the bill is lost: the request ends, and the line still names it', async () => {
      const call = await askedBack(setting);
      call.fakes.register.setAvailability('stale');
      await call.words('No.');
      // On a linked call the loss of the bill is told as well.
      expect(call.heard()).toEqual(
        setting.mode === 'staffed' ? [FEED_LOST, COFFEE_CANCELLED] : [COFFEE_CANCELLED],
      );
      expect(call.gate()).toBe('none');
      call.expectNothing();
    });
  },
);

describe.each(titledSettings())('[T06] %s: 2 after a question back', (_title, setting) => {
  it('[T06] ends what waits with the words a 2 has', async () => {
    const call = await askedBack(setting);
    await call.press('2');
    expect(call.heard()).toEqual([REFUSED[setting.kind]]);
    expect(call.gate()).toBe('none');
    call.expectNothing();
  });
});
