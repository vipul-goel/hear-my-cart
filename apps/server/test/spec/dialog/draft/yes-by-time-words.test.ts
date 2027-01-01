import { describe, expect, it } from 'vitest';

import { sentencesOf } from '../../../../../../tests/support/mock-relay-caller/speech.js';
import {
  SETTINGS,
  TOTAL_QUESTION,
  WITHDRAWALS,
  QuestionCall,
  answerWith,
  asking,
  titledSettings,
  type Kind,
  type Setting,
} from './spoken-consent-support.js';

/*
 * What the caller hears around a question that a spoken yes can answer, word for word: how the
 * question ends, and what is said when a yes may have come too early (docs/FEATURES.md, sections 6.5
 * and 6.8; docs/TEST_PLAN.md, T06). Whole calls over fakes, staffed and in a solo demo. The platform
 * reports every sentence as it ends, so the question's own end is known on the calls that go by the
 * platform's events. The numbers are written out, so that another value in the server fails these
 * tests.
 */

type Lines = Readonly<Record<Kind, string>>;

const QUESTION: Lines = {
  draft: 'Instant coffee, 200 g packet. Ask the cashier to change two packets to one?',
  withdrawal: 'Do you want to withdraw your request for instant coffee?',
};
const HOW_TO_ANSWER: Lines = {
  draft: ' Please say yes to send it, or no to cancel it.',
  withdrawal: ' Please say yes to withdraw it, or no to keep it.',
};
const reading = (kind: Kind): string => `${QUESTION[kind]}${HOW_TO_ANSWER[kind]}`;
const withKeys = (kind: Kind): string =>
  `${QUESTION[kind]} Say yes or no, or press 1 for yes, 2 for no.`;
const whilePaused = (kind: Kind): string => `${QUESTION[kind]} Press 1 for yes, 2 for no.`;

const TOO_EARLY: Lines = {
  draft: 'That may have come too early, so nothing was sent. Let me ask again.',
  withdrawal:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
};
const NOT_YET: Lines = {
  draft: 'Nothing was sent yet. Let me ask again.',
  withdrawal: 'Your request was not withdrawn yet. Let me ask again.',
};
const CANNOT_CONFIRM: Lines = {
  draft:
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  withdrawal:
    'I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.',
};
const STILL_CANNOT_TELL: Lines = {
  draft:
    'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.',
  withdrawal:
    'I still cannot tell whether you heard the whole question, so I cannot withdraw your request. You can still ask about your bill.',
};
const SAY_YES_OR_NO = 'Please say yes or no.';

/**
 * How long after the end of the message a plain "yes" counts. The last sentence takes 1.4 s to play,
 * so the question ended 1,400 ms before it: 300 ms for the guard window, 2,520 ms, and 600 ms for the
 * word are counted from there.
 */
const OWN_YES_MS = 300 + 3_120 - 1_400;
/** The same where only the end of the whole message is known. */
const WHOLE_YES_MS = 300 + 3_120;

const yesCountsMs = ({ tracker }: Setting): number =>
  tracker === 'event' ? OWN_YES_MS : WHOLE_YES_MS;

const settings = titledSettings();
const onEvents = titledSettings(SETTINGS.filter(({ tracker }) => tracker === 'event'));

/** The question was sent just now. What came before it is not looked at. */
async function asked(setting: Setting): Promise<QuestionCall> {
  const call = await asking(setting);
  call.heard();
  return call;
}

/** The whole message was heard, and it ended just now. */
async function heardOut(setting: Setting): Promise<QuestionCall> {
  const call = await asked(setting);
  await call.hearOut();
  return call;
}

/** The message just said is heard to its end, and a yes with no sign comes so long after it. */
async function yesAfter(call: QuestionCall, ms: number): Promise<string[]> {
  await call.hearOut();
  await call.pass(ms);
  await call.words('Yes.');
  return call.heard();
}

describe.each(settings)('[T06][F05] %s: how the question ends', (_title, setting) => {
  const { kind } = setting;

  it('[T06][F05] the first reading: the question, and one sentence on how to answer', async () => {
    const call = await asking(setting);
    expect(call.lines().at(-1)).toBe(reading(kind));
  });

  it('[T06][F05] the same after an answer about the bill', async () => {
    const call = await heardOut(setting);
    await call.answer(TOTAL_QUESTION);
    await call.pass(1_000);
    expect(call.heard()).toEqual([expect.stringMatching(/^Your current total is/), reading(kind)]);
  });

  it('[T06][F05] with the keys after two failures in a row, and then in place of that sentence', async () => {
    const call = await asked(setting);
    expect(await yesAfter(call, 400)).toEqual([TOO_EARLY[kind], reading(kind)]);
    expect(await yesAfter(call, 400)).toEqual([TOO_EARLY[kind], withKeys(kind)]);
    expect(await yesAfter(call, 400)).toEqual([TOO_EARLY[kind], withKeys(kind)]);
    call.expectNothing();
  });

  it('[T06][F05] with the keys when the caller asks for them', async () => {
    const call = await heardOut(setting);
    await call.answer('Which keys?');
    expect(call.heard()).toEqual([withKeys(kind)]);
  });

  it('[T06][F05] a yes to the question with its keys counts by the same time', async () => {
    for (const early of [1, 0]) {
      const call = await heardOut(setting);
      await call.answer('Which keys?');
      await call.hearOut();
      await call.pass(yesCountsMs(setting) - early);
      await call.words('Yes.');
      if (early > 0) call.expectNothing();
      else call.expectOnce();
    }
  });

  it('[T06][F05] "Please say yes or no." after a silence stays as it was, and a yes after it counts', async () => {
    const call = await heardOut(setting);
    await call.silence(8_000);
    expect(call.heard()).toEqual([SAY_YES_OR_NO]);
    await call.words('Yes.');
    call.expectOnce();
  });

  it('[T06][F05] "Please say yes or no." after "okay" stays as it was', async () => {
    const call = await heardOut(setting);
    await call.answer('Okay.');
    await call.pass(1_000);
    expect(call.heard()).toEqual([SAY_YES_OR_NO, reading(kind)]);
    call.expectNothing();
  });
});

describe.each(settings.filter(([, { tracker }]) => tracker === 'event'))(
  '[T06][F05][T12] %s: while speech is paused',
  (_title, setting) => {
    const { kind } = setting;

    /** Speech is paused, and the question is asked by key. Nothing of it has been played. */
    async function pausedQuestion(): Promise<QuestionCall> {
      const call = kind === 'draft' ? new QuestionCall(setting) : await heardOut(setting);
      if (kind === 'draft') await call.linked();
      await call.press('*');
      await call.hearOut();
      call.heard();
      if (kind === 'withdrawal') await call.press('6');
      else {
        await call.press('#');
        await call.press('1');
        await call.press('1');
        await call.press('1#');
      }
      return call;
    }

    it('[T06][F05][T12] only the keys follow the question', async () => {
      const call = await pausedQuestion();
      expect(call.lines().at(-1)).toBe(whilePaused(kind));
    });

    it('[T06][F05][T12] a yes does nothing there however late it comes, and one 1 does it once', async () => {
      const call = await pausedQuestion();
      await call.untilArmed();
      const before = [call.sent(), call.withdrawn()];
      await call.pass(4_000);
      await call.words('Yes.');
      await call.pass(1_000);
      expect([call.sent(), call.withdrawn()]).toEqual(before);
      await call.press('1');
      const [sent = 0, withdrawn = 0] = before;
      expect([call.sent(), call.withdrawn()]).toEqual(
        kind === 'draft' ? [sent + 1, withdrawn] : [sent, withdrawn + 1],
      );
    });
  },
);

describe.each(settings)('[T06][F05] %s: a yes that may have come too early', (_title, setting) => {
  const { kind } = setting;

  const EARLY: readonly (readonly [string, (call: QuestionCall) => Promise<void>])[] = [
    [
      'over the question, which it cuts off',
      async (call) => {
        await call.player.startPlaying({ pass: call.pass });
        await call.player.cutByVoice('Yes.', { pass: call.pass });
      },
    ],
    [
      'in the last guard window',
      async (call) => {
        await call.hearOut();
        await call.pass(299);
        await call.words('Yes.');
      },
    ],
    [
      'a millisecond before its time, with no sign that it was begun',
      async (call) => {
        await call.hearOut();
        await call.pass(yesCountsMs(setting) - 1);
        await call.words('Yes.');
      },
    ],
    [
      'a millisecond before its time, begun right before its words',
      async (call) => {
        await call.hearOut();
        await call.pass(yesCountsMs(setting) - 3);
        await call.frame('callerSpeaking', { state: 'on' });
        await call.pass(2);
        await call.words('Yes.');
      },
    ],
  ];

  it.each(EARLY)(
    '[T06][F05] %s: the caller hears that it came too early, then the whole question, and a yes to that counts once',
    async (_when, say) => {
      const call = await asked(setting);
      await say(call);
      call.expectNothing();
      expect(call.heard()).toEqual([TOO_EARLY[kind], reading(kind)]);
      expect(call.asked, 'the model is not asked').not.toContain('Yes.');
      await yesAfter(call, yesCountsMs(setting));
      call.expectOnce();
    },
  );

  // Nothing is reported as cut off here, but the yes came before the message had been played. The call
  // knows that the message is still to be heard, also by the platform's events, so there is no doubt
  // about the playback: the yes came too early, and the caller hears that.
  const STILL_PLAYED: readonly (readonly [string, (call: QuestionCall) => Promise<void>])[] = [
    ['before the message begins to play', () => Promise.resolve()],
    [
      'while the message is still being played',
      async (call) => {
        await call.player.startPlaying({ pass: call.pass });
        await call.pass(200);
      },
    ],
  ];

  it.each(STILL_PLAYED)(
    '[T06][F05] %s, with nothing cut off: the caller hears that it came too early, then the whole question, and a yes to that counts once',
    async (_when, reach) => {
      const call = await asked(setting);
      await reach(call);
      await call.words('Yes.');
      call.expectNothing();
      expect(call.heard()).toEqual([TOO_EARLY[kind], reading(kind)]);
      await yesAfter(call, yesCountsMs(setting));
      call.expectOnce();
    },
  );

  it('[T06][F05] at its time it counts at once, and neither line is said', async () => {
    const call = await heardOut(setting);
    await call.pass(yesCountsMs(setting));
    await call.words('Yes.');
    call.expectOnce();
    const said = call.lines().join(' ');
    expect(said).not.toContain(TOO_EARLY[kind]);
    expect(said).not.toContain(NOT_YET[kind]);
  });

  it('[T06][F05] "Repeat." after it gives the question alone, not the line before it', async () => {
    const call = await asked(setting);
    expect(await yesAfter(call, 400)).toEqual([TOO_EARLY[kind], reading(kind)]);
    await call.hearOut();
    await call.answer('Repeat that.');
    expect(call.heard()).toEqual([reading(kind)]);
    call.expectNothing();
  });
});

describe.each(onEvents)(
  '[T06][F05] %s: a yes over the sentence after the question',
  (_t, setting) => {
    const { kind } = setting;

    /** The question itself was reported as played just now. The sentence after it goes on. */
    async function questionHeard(): Promise<QuestionCall> {
      const call = await asked(setting);
      expect(call.lines().at(-1)).toBe(reading(kind));
      const sentences = call.player.unheard().flatMap(sentencesOf).length - 1;
      await call.player.startPlaying({ pass: call.pass, sentences });
      return call;
    }

    it('[T06][F05] it cuts the message off and does nothing: the caller hears that it came too early', async () => {
      const call = await questionHeard();
      await call.pass(700);
      await call.player.cutByVoice('Yes.', { pass: call.pass });
      call.expectNothing();
      expect(call.heard()).toEqual([TOO_EARLY[kind], reading(kind)]);
      await yesAfter(call, OWN_YES_MS);
      call.expectOnce();
    });

    it('[T06][F05] a yes begun as the question ends, with words in good time: too early all the same', async () => {
      const early = await questionHeard();
      await early.frame('callerSpeaking', { state: 'on' });
      await yesAfter(early, WHOLE_YES_MS);
      early.expectNothing();
      expect(early.lines().slice(-2)).toEqual([TOO_EARLY[kind], reading(kind)]);

      const inTime = await questionHeard();
      await yesAfter(inTime, WHOLE_YES_MS);
      inTime.expectOnce();
    });
  },
);

/** The register stops sending the bill, the call says so by itself, and the bill is sent again. */
async function safetyLineSaid(call: QuestionCall): Promise<void> {
  call.fakes.register.setAvailability('stale');
  await call.pass(1_000);
  call.fakes.register.setAvailability(null);
  await call.pass(0);
  expect(call.heard(), 'the safety line alone').toEqual([
    'There is a connection problem. I cannot give current bill details right now.',
  ]);
}

/**
 * The bill of a solo demo is always live, so that line is not said there. What came of a request is:
 * the caller cuts it off, hears the next question to its end, and then the line is said again.
 */
async function outcomeSaidAgain(call: QuestionCall): Promise<void> {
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
  call.sentenceMs = Number.POSITIVE_INFINITY;
  expect(call.heard(), 'nothing came while the question played').toEqual([]);
  await call.pass(1_500);
  expect(call.heard(), 'the outcome alone').toEqual([outcome]);
}

describe.each(settings)(
  '[T06][F05] %s: a yes that did not count for another reason',
  (_t, setting) => {
    const { kind } = setting;

    it('[T06][F05] while earlier words are still being worked out: the line of before', async () => {
      // The model may take long here, so that the yes is in good time by the clock.
      const call = await heardOut({ ...setting, modelTimeoutMs: 9_000 });
      call.reply(TOTAL_QUESTION, answerWith({ kind: 'query', field: 'total' }, 8_000));
      await call.answer(TOTAL_QUESTION);
      await call.pass(4_000);
      call.heard();
      await call.words('Yes.');
      call.expectNothing();
      expect(call.heard()).toEqual([NOT_YET[kind], reading(kind)]);
    });

    it('[T06][F05] after something else was said since the question: the line of before', async () => {
      const call = await heardOut(setting);
      await call.untilArmed();
      await (setting.mode === 'staffed' ? safetyLineSaid : outcomeSaidAgain)(call);
      await call.hearOut();
      await call.pass(4_000);
      await call.words('Yes.');
      call.expectNothing();
      expect(call.heard()).toEqual([NOT_YET[kind], reading(kind)]);
    });

    it('[T06][F05] a 1 while earlier words are still being worked out: the line of before', async () => {
      const call = await heardOut(setting);
      call.reply(TOTAL_QUESTION, answerWith({ kind: 'query', field: 'total' }, 2_500));
      await call.answer(TOTAL_QUESTION);
      await call.press('1');
      call.expectNothing();
      expect(call.heard()).toEqual([NOT_YET[kind], reading(kind)]);
    });
  },
);

describe.each(
  titledSettings(
    SETTINGS.filter(({ tracker }) => tracker === 'event').map((setting) => ({
      ...setting,
      tracker: 'fail-closed' as const,
    })),
  ),
)('[T06][F05] %s: no end of a message is ever known', (_title, setting) => {
  const { kind } = setting;

  it('[T06][F05] a yes, however late, gets the line on that and never the new one, and after three the call gives up reading', async () => {
    const call = await asked(setting);
    expect(await yesAfter(call, WHOLE_YES_MS)).toEqual([CANNOT_CONFIRM[kind], reading(kind)]);
    expect(await yesAfter(call, WHOLE_YES_MS)).toEqual([CANNOT_CONFIRM[kind], withKeys(kind)]);
    expect((await yesAfter(call, WHOLE_YES_MS)).at(-1)).toBe(STILL_CANNOT_TELL[kind]);
    expect((await yesAfter(call, WHOLE_YES_MS)).at(-1)).toBe(STILL_CANNOT_TELL[kind]);
    call.expectNothing();
    expect(call.lines()).not.toContain(TOO_EARLY[kind]);
  });
});

describe.each(titledSettings(WITHDRAWALS.filter(({ tracker }) => tracker === 'event')))(
  '[T06][F05] %s: the line on how the request stands comes before the offer in the same speech',
  (_title, setting) => {
    it('[T06][F05] the platform reports both sentence by sentence: a yes counts from the end of the question itself', async () => {
      for (const early of [1, 0]) {
        const call = await asking(setting);
        expect(call.player.unheard().length, 'a line before the offer').toBeGreaterThan(1);
        await yesAfter(call, OWN_YES_MS - early);
        if (early > 0) call.expectNothing();
        else call.expectOnce();
      }
    });
  },
);
