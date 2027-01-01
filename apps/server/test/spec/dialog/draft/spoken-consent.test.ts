import { describe, expect, it } from 'vitest';

import { lineChange } from '../../../../src/services/requests/test-support.js';
import {
  ALREADY_SENT,
  DRAFTS,
  FIRST_START_MS,
  GUARD_MS,
  NAMES_A_KEY,
  NOT_COUNTED,
  REFUSED,
  SAY_YES_OR_NO,
  SPOKEN_MS,
  STATUS_QUESTION,
  TIME_IS_UP,
  TOO_EARLY,
  TOTAL_QUESTION,
  WITHDRAWALS,
  answerWith,
  armed,
  askedBy,
  asking,
  titledSettings,
  type QuestionCall,
  type Setting,
} from './spoken-consent-support.js';

/*
 * A spoken yes or no to a request that was read back, and to the offer to withdraw one, over whole
 * calls (docs/FEATURES.md, sections 6.5 and 6.8; docs/TEST_PLAN.md, T06): on a staffed call and in a
 * solo demo, with the tracker that judges the platform's events and with the one the test tells.
 * Nothing but a clear yes that was begun late enough, or a fresh 1, sends or withdraws. Nothing here
 * is evidence for a phone call.
 */

/** How a request stands that the caller has withdrawn. As built. */
const WITHDRAWN = 'You withdrew your request for instant coffee. Two packets are on the register.';

/** One way to get the confirmation wrong. It starts as the question is sent, with nothing played. */
interface Wrong {
  readonly title: string;
  readonly act: (call: QuestionCall) => Promise<void>;
}

const heardThen =
  (act: (call: QuestionCall) => Promise<void>) =>
  async (call: QuestionCall): Promise<void> => {
    await call.untilArmed();
    await act(call);
  };

const WRONG: readonly Wrong[] = [
  {
    title: 'a yes before the question has begun to play',
    act: (call) => call.player.cutByVoice('Yes.', { pass: call.pass }),
  },
  {
    title: 'a yes over the question, before it ends',
    act: async (call) => {
      await call.player.startPlaying({ pass: call.pass });
      await call.player.cutByVoice('Yes.', { pass: call.pass });
    },
  },
  {
    title: 'a yes in the guard window',
    act: async (call) => {
      await call.hearOut();
      await call.pass(GUARD_MS - 1);
      expect(call.gate()).toBe('reading');
      await call.words('Yes.');
    },
  },
  {
    title: 'a yes begun in the guard window, with its words after it',
    act: async (call) => {
      await call.hearOut();
      await call.pass(GUARD_MS - 50);
      await call.speak('Yes.');
    },
  },
  {
    title: 'a yes begun just before a beginning counts',
    act: heardThen(async (call) => {
      await call.pass(FIRST_START_MS - 20);
      await call.speak('Yes.');
    }),
  },
  {
    title: 'a yes with no sign of when it began, with its words too soon',
    act: heardThen(async (call) => {
      await call.pass(FIRST_START_MS + SPOKEN_MS);
      await call.words('Yes.');
    }),
  },
  {
    title: 'a yes whose beginning is reported together with its words',
    act: heardThen(async (call) => {
      await call.pass(1_000);
      await call.player.speak('Yes.', { pass: call.pass, reportedLate: true });
    }),
  },
  { title: 'a yes with other words', act: heardThen((call) => call.answer('Yes, but not yet.')) },
  { title: 'a yes and a no', act: heardThen((call) => call.answer('Yes. No.')) },
  { title: 'a yes asked as a question', act: heardThen((call) => call.answer('Yes?')) },
  { title: 'an unclear answer', act: heardThen((call) => call.answer('Okay.')) },
  { title: 'a sound that is no word', act: heardThen((call) => call.answer('Hmm.')) },
  {
    title: 'a 1 before the question ends',
    act: (call) => call.player.cutWithKey('1', { pass: call.pass }),
  },
  {
    title: 'digits that were typed ahead',
    act: (call) =>
      call.together(['dtmf', { digit: '1' }], ['dtmf', { digit: '1' }], ['dtmf', { digit: '1' }]),
  },
  {
    title: 'the question interrupted by other words',
    act: async (call) => {
      await call.player.startPlaying({ pass: call.pass });
      await call.player.cutByVoice('Over here, please.', { pass: call.pass });
    },
  },
];

const wrongs = WRONG.map(({ title, act }) => [title, act] as const);

describe.each(titledSettings())('[T06] %s: an invalid answer', (_title, setting) => {
  it.each(wrongs)(
    '[T06] %s: nothing happens, and one fresh yes to the question after it counts once',
    async (_what, act) => {
      const call = await asking(setting);
      await act(call);
      call.expectNothing();
      await call.untilArmed();
      call.expectNothing('hearing the question again');
      await call.freshYes();
      await call.silence(3_000);
      call.expectOnce();
    },
  );

  it.each(wrongs)(
    '[T06] %s: nothing happens, and one fresh 1 to the question after it counts once',
    async (_what, act) => {
      const call = await asking(setting);
      await act(call);
      call.expectNothing();
      await call.untilArmed();
      await call.press('1');
      await call.silence(3_000);
      call.expectOnce();
    },
  );

  it.each(wrongs)('[T06] %s: nothing happens in all the silence after it', async (_what, act) => {
    const call = await asking(setting);
    await act(call);
    await call.silence(70_000);
    call.expectNothing();
    expect(call.gate()).toBe('none');
  });

  it('[T06] partial words are never an answer', async () => {
    const call = await armed(setting);
    await call.pass(5_000);
    for (const text of ['Yes', 'Yes.', 'Go ahead']) {
      await call.frame('promptPartial', { text });
      await call.pass(500);
    }
    await call.frame('promptPartial', { text: 'No' });
    call.expectNothing();
    expect(call.gate(), 'the question still waits').not.toBe('none');
    expect(call.asked).not.toContain('Yes');
  });
});

describe.each(titledSettings())('[T06] %s: a yes that did not count', (_title, setting) => {
  it('[T06] gets one line and the question again at once, and is not put to the model', async () => {
    const call = await armed(setting);
    await call.pass(FIRST_START_MS - 20);
    const asked = call.asked.length;
    await call.speak('Yes.');
    expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.question]);
    expect(call.asked).toHaveLength(asked);
    await call.untilArmed();
    expect(call.heard(), 'once').toEqual([]);
  });

  it('[T06] the question names the keys only from the second failure in a row on', async () => {
    const call = await armed(setting);
    await call.words('Yes.');
    expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.question]);
    await call.untilArmed();
    await call.words('Yes.');
    expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.withKeys]);
    await call.untilArmed();
    await call.words('Yes.');
    expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.withKeys]);
    call.expectNothing();
  });

  it('[T06] an answered question about the bill between two failures sets their count back', async () => {
    const call = await armed(setting);
    await call.words('Yes.');
    expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.question]);
    await call.untilArmed();
    await call.answer(TOTAL_QUESTION);
    await call.pass(1_000);
    expect(call.heard()).toEqual([expect.stringMatching(/^Your current total is/), call.question]);
    await call.untilArmed();
    await call.words('Yes.');
    expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.question]);
    call.expectNothing();
  });

  it('[T06] an unclear answer is a failure too: a line and the question again, with the keys the second time', async () => {
    const call = await armed(setting);
    await call.answer('Okay.');
    await call.pass(2_000);
    const first = call.heard();
    expect(first).toHaveLength(2);
    expect(first.at(-1)).toBe(call.question);
    expect(first[0], 'no reminder of what waits').not.toMatch(/still waiting/i);
    expect(first[0], 'no key').not.toMatch(NAMES_A_KEY);
    await call.untilArmed();
    await call.words('Yes.');
    expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.withKeys]);
    call.expectNothing();
  });

  it('[T06] a new question starts with no failures', async () => {
    const call = await armed(setting);
    await call.words('Yes.');
    await call.untilArmed();
    await call.words('Yes.');
    await call.words('No.');
    await call.silence(12_000);
    call.heard();
    await call.askAnew();
    await call.untilArmed();
    await call.words('Yes.');
    expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.question]);
    call.expectNothing();
  });

  it('[T06] a yes to an earlier question, begun before the new one was read, does not answer it', async () => {
    const call = await armed(setting);
    await call.words('Yes.');
    await call.frame('callerSpeaking', { state: 'on' });
    await call.untilArmed();
    call.heard();
    await call.pass(SPOKEN_MS);
    await call.words('Yes.');
    expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.withKeys]);
    call.expectNothing();
  });
});

describe.each(titledSettings())('[T06] %s: a yes that counts', (_title, setting) => {
  it('[T06] by voice first and then by key, and by key first and then by voice: once each', async () => {
    for (const order of [['voice', 'key'] as const, ['key', 'voice'] as const]) {
      const call = await asking(setting);
      for (const [index, way] of order.entries()) {
        if (index > 0) await call.askAnew();
        await call.untilArmed();
        if (way === 'voice') await call.answer('Yes.');
        else await call.press('1');
        await call.silence(12_000);
        call.expectOnce();
        if (setting.kind === 'draft') await call.declineOpen();
      }
    }
  });

  it('[T06] the moment a beginning counts, it sends or withdraws once, and the model is not asked', async () => {
    const call = await armed(setting);
    const asked = call.asked.length;
    await call.answer('Yes, please.');
    call.expectOnce();
    expect(call.asked).toHaveLength(asked);
    expect(call.gate()).toBe('none');
    expect(call.heard().join(' ')).not.toContain(call.asks);
  });

  it('[T06] "Ok, yes." and "Yes, ok." count as a yes, and "Ok." alone does not', async () => {
    for (const words of ['Ok, yes.', 'Yes, ok.']) {
      const call = await armed(setting);
      await call.answer(words);
      call.expectOnce();
    }
    const call = await armed(setting);
    await call.answer('Ok.');
    await call.pass(2_000);
    call.expectNothing();
    const said = call.heard();
    expect(said).toHaveLength(2);
    expect(said[1]).toBe(call.question);
  });

  it('[T06] a second yes and a third send nothing, ask the model nothing and get no line', async () => {
    const call = await armed(setting);
    await call.answer('Yes.');
    await expectSilentYes(call);
  });

  /** The confirmation was given a moment ago: one more yes has no effect that anyone can notice. */
  async function expectSilentYes(call: QuestionCall): Promise<void> {
    const givenAt = call.now();
    const asked = call.asked.length;
    await call.hearOutcome();
    const said = call.lines().length;
    expect(call.now() - givenAt, 'soon after').toBeLessThan(8_000);
    await call.speak('Yes.');
    await call.pass(1_000);
    call.expectOnce();
    expect(call.asked).toHaveLength(asked);
    expect(call.lines().slice(said), 'no line for it').toEqual([]);
  }

  it('[T06] yes and then 1, and 1 and then yes: once', async () => {
    const yesFirst = await armed(setting);
    await yesFirst.answer('Yes.');
    await yesFirst.press('1');
    await yesFirst.silence(12_000);
    yesFirst.expectOnce();

    const oneFirst = await armed(setting);
    await oneFirst.press('1');
    await expectSilentYes(oneFirst);
  });

  it('[T06] a yes and then a no: it stays done, and the call says how it stands', async () => {
    const call = await armed(setting);
    await call.answer('Yes.');
    await call.hearOutcome();
    call.heard();
    const asked = call.asked.length;
    await call.speak('No.');
    await call.pass(1_000);
    call.expectOnce();
    expect(call.asked).toHaveLength(asked);
    expect(call.heard()).toEqual([setting.kind === 'draft' ? ALREADY_SENT : WITHDRAWN]);
  });
});

describe.each(titledSettings(DRAFTS))('[T06] %s: a request that was sent', (_title, setting) => {
  it('[T06] the words "To withdraw it, ask for its status." are true: the status offers the withdrawal', async () => {
    const call = await armed(setting);
    await call.press('1');
    await call.hearOutcome();
    call.heard();
    await call.speak(STATUS_QUESTION);
    await call.pass(1_500);
    expect(call.heard().at(-1)).toContain(askedBy('withdrawal'));
    call.expectOnce();
  });
});

describe.each(titledSettings(WITHDRAWALS))('[T06] %s: asked for its status', (_title, setting) => {
  it('[T06] the offer comes again as the last thing said, and one yes to it withdraws once', async () => {
    const call = await armed(setting);
    await call.answer(STATUS_QUESTION);
    await call.pass(1_500);
    expect(call.heard().at(-1)).toContain(call.asks);
    // Said before the new offer was heard: it answers nothing.
    await call.words('Yes.');
    call.expectNothing();
    await call.untilArmed();
    await call.answer('Yes.');
    call.expectOnce();
  });
});

describe.each(titledSettings())('[T06] %s: a no', (_title, setting) => {
  const STATES: readonly (readonly [string, (call: QuestionCall) => Promise<void>])[] = [
    [
      'over the question',
      async (call) => {
        await call.player.startPlaying({ pass: call.pass });
        await call.player.cutByVoice('No.', { pass: call.pass });
      },
    ],
    [
      'in the guard window',
      async (call) => {
        await call.hearOut();
        await call.pass(GUARD_MS - 1);
        await call.words('No.');
      },
    ],
    ['after the question, with no sign of when it began', heardThen((call) => call.words('No.'))],
    ['after the question', heardThen((call) => call.answer('No, thanks.'))],
    [
      'after a yes that did not count',
      heardThen(async (call) => {
        await call.words('Yes.');
        await call.words('No.');
      }),
    ],
    [
      'while the words before it are with the model',
      heardThen(async (call) => {
        call.reply(TOTAL_QUESTION, answerWith({ kind: 'query', field: 'total' }, 2_000));
        await call.answer(TOTAL_QUESTION);
        await call.words('No.');
      }),
    ],
    ['with the key 2', heardThen((call) => call.press('2'))],
  ];

  it.each(STATES)('[T06] %s ends it: nothing is sent, then or later', async (_what, act) => {
    const call = await asking(setting);
    await act(call);
    expect(call.gate()).toBe('none');
    expect(call.heard().at(-1)).toBe(REFUSED[setting.kind]);
    expect(call.asked).not.toContain('No.');
    // A yes, a no and a key after it bring nothing back. A second no within ten seconds gets no line,
    // so all that is still to be heard is said quickly.
    call.sentenceMs = 1_000;
    await call.hearOut();
    await call.speak('No.');
    await call.pass(1_000);
    expect(call.heard(), 'a second no gets no line').toEqual([]);
    await call.speak('Yes.');
    await call.press('1');
    await call.silence(60_000);
    call.expectNothing();
    expect(call.heard().join(' ')).not.toContain(call.asks);
  });
});

/** The item whose changes an alert tells of. Asked for by voice, while the question waits. */
async function followTheTea(call: QuestionCall): Promise<void> {
  call.reply('Follow the tea.', (context) => {
    const tea = context.candidates.find(({ label }) => /\btea\b/i.test(label));
    return answerWith(tea === undefined ? { kind: 'clarify' } : { kind: 'watch', ref: tea.ref });
  });
  await call.answer('Follow the tea.');
}

/**
 * A line of the call's own was sent just now, after a question that was heard to its end: one of those
 * that are never held back while a question waits. On a staffed call it is the safety line, as the
 * register stops sending the bill and sends it again. The bill of a solo demo is always live, so there
 * it is an outcome that the caller had cut off and that is said again.
 */
async function ownLineSaid(setting: Setting): Promise<QuestionCall> {
  const call = await armed(setting);
  if (setting.mode === 'staffed') {
    call.fakes.register.setAvailability('stale');
    await call.pass(1_000);
    call.fakes.register.setAvailability(null);
    await call.pass(0);
    expect(call.heard(), 'the safety line alone').toEqual([
      'There is a connection problem. I cannot give current bill details right now.',
    ]);
    return call;
  }
  const draft = setting.kind === 'draft';
  const outcome = draft
    ? 'The cashier declined your request for instant coffee. Two packets are on the register.'
    : 'The cashier would like to check the item with you.';
  // The question gets its answer, and the cashier acts on the request that is open then.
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
  // The caller cuts it off and has the next question asked, which is heard before it comes again.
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
  return call;
}

describe.each(titledSettings())('[T06] %s: after an answer to the caller', (_title, setting) => {
  interface Answered {
    readonly title: string;
    readonly act: (call: QuestionCall) => Promise<void>;
    readonly line: RegExp;
  }
  const ANSWERED: readonly Answered[] = [
    {
      title: 'an answered total',
      act: (call) => call.answer(TOTAL_QUESTION),
      line: /^Your current total is/,
    },
    // With an offer to withdraw the status ends with that offer, which has a test of its own.
    ...(setting.kind === 'draft'
      ? [
          {
            title: 'the status of the request',
            act: (call: QuestionCall) => call.answer(STATUS_QUESTION),
            line: /./,
          },
        ]
      : []),
    {
      title: 'help',
      act: (call) => call.answer('Help.'),
      line: /^You can say yes or no, or ask about your bill\. To hear the keys, say, which keys\.$/,
    },
    { title: 'the start of a watch', act: followTheTea, line: /\btea\b/i },
  ];

  it.each(ANSWERED.map((answered) => [answered.title, answered] as const))(
    '[T06] %s: the question comes next, once and with nothing before it, and one yes or one 1 to that reading counts once',
    async (_what, { act, line }) => {
      for (const way of ['voice', 'key'] as const) {
        const call = await armed(setting);
        await act(call);
        await call.pass(2_000);
        expect(call.heard()).toEqual([expect.stringMatching(line), call.question]);
        call.expectNothing();
        await call.untilArmed();
        call.expectNothing('hearing the question again');
        expect(call.heard(), 'once').toEqual([]);
        if (way === 'voice') await call.answer('Yes.');
        else await call.press('1');
        await call.silence(2_000);
        call.expectOnce();
      }
    },
  );
});

describe.each(titledSettings())('[T06] %s: a yes after another line', (_title, setting) => {
  const staffed = setting.mode === 'staffed';
  const scripted = setting.tracker === 'scripted';

  /** One line that is never held back while the question waits. */
  interface Between {
    readonly title: string;
    /** Whether the line can come there on these calls. Left out when it can on every call. */
    readonly on?: boolean;
    /** From a question heard to its end to the line. */
    readonly act: (call: QuestionCall) => Promise<void>;
    readonly line: string;
    /** The question before the line is a new one that is still playing: both are heard out together. */
    readonly overTheQuestion?: true;
  }

  const NO_BILL_DETAILS =
    'There is a connection problem. I cannot give current bill details right now.';
  /** What the cashier did with the request before, or with the one that is offered for withdrawal. */
  const OUTCOME =
    setting.kind === 'draft'
      ? 'The cashier declined your request for instant coffee. Two packets are on the register.'
      : 'The cashier would like to check the item with you.';

  /** The cashier declines the open request, or, when it is to be withdrawn, asks for a check. */
  function cashierActs(call: QuestionCall): void {
    const open = call.fakes.requests.sent().at(-1);
    if (open === undefined) throw new Error('No request was sent.');
    call.fakes.requests.update(
      open.requestId,
      setting.kind === 'draft'
        ? { status: 'DECLINED', decision: 'declined' }
        : { status: 'DISCUSS' },
    );
  }

  /** The question that waits gets its answer, after which a request is open and no question waits. */
  async function requestOpen(call: QuestionCall): Promise<void> {
    await call.press(setting.kind === 'draft' ? '1' : '2');
    await call.hearOutcome();
    await call.pass(3_000);
    call.heard();
  }

  /** The cashier acts on a request that is open, and what came of it begins to play. */
  async function outcomePlays(call: QuestionCall): Promise<void> {
    await requestOpen(call);
    cashierActs(call);
    await call.pass(1_000);
    expect(call.heard()[0], 'the outcome, the first time').toBe(OUTCOME);
    await call.player.startPlaying({ pass: call.pass });
  }

  /**
   * The caller cuts the outcome off and has the next question asked before it is said again: a request
   * in speech, after a short sound that cut it off, or the offer with the key 6 that cuts it off.
   */
  async function cutByTheNextQuestion(call: QuestionCall): Promise<void> {
    if (setting.kind === 'draft') {
      await call.player.cutBySound();
      await call.draftRead();
    } else {
      await call.player.cutWithKey('6', { pass: call.pass });
      expect(call.heard().at(-1), 'the offer again').toBe(call.question);
    }
  }

  const BETWEEN: readonly Between[] = [
    {
      title: 'the safety line, as the register stops sending the bill and sends it again',
      // The bill of a solo demo is always live.
      on: staffed,
      act: async (call) => {
        call.fakes.register.setAvailability('stale');
        await call.pass(1_000);
        call.fakes.register.setAvailability(null);
      },
      line: NO_BILL_DETAILS,
    },
    {
      title: 'the safety line, after three errors of the platform in a row',
      // After an error the tracker that judges the events no longer knows whether the question was
      // heard to its end. A yes then gets the line for that, which has tests of its own.
      on: scripted,
      act: async (call) => {
        for (let error = 0; error < 3; error += 1) {
          await call.frame('error', { description: 'made up' });
        }
      },
      line: NO_BILL_DETAILS,
    },
    {
      title: 'an outcome that the caller had cut off, said again',
      act: async (call) => {
        await outcomePlays(call);
        await cutByTheNextQuestion(call);
      },
      line: OUTCOME,
      overTheQuestion: true,
    },
    {
      title: 'an outcome that the caller had cut off twice, said a third time',
      // A solo demo with the tracker that judges the events has neither of the safety lines above.
      on: !staffed,
      act: async (call) => {
        await outcomePlays(call);
        // The key 3 cuts it off and gets the total, which is heard. The outcome follows and is cut.
        await call.player.cutWithKey('3', { pass: call.pass });
        await call.pass(2_000);
        expect(call.heard().slice(0, 2), 'the outcome, the second time').toEqual([
          expect.stringMatching(/^Your current total is/),
          OUTCOME,
        ]);
        await call.player.startPlaying({ pass: call.pass, sentences: 1 });
        await cutByTheNextQuestion(call);
      },
      line: OUTCOME,
      overTheQuestion: true,
    },
  ];
  const LINES = BETWEEN.filter(({ on }) => on !== false).map(
    (between) => [between.title, between] as const,
  );

  /** The line in between is said and heard, the guard window is over, and nothing else is said. */
  async function afterLine(between: Between): Promise<QuestionCall> {
    const call = await armed(setting);
    await between.act(call);
    await call.pass(2_000);
    await call.untilArmed();
    expect(call.heard(), 'what was said in between').toEqual([between.line]);
    call.expectNothing();
    return call;
  }

  it.each(LINES)(
    '[T06] after %s it sends nothing and gets the question again, and a yes to that counts',
    async (_what, between) => {
      // A yes that comes late enough for the question gets the line for what was said since.
      const call = await afterLine(between);
      await call.answer('Yes.');
      const said = call.heard();
      call.expectNothing();
      expect(said).toEqual([NOT_COUNTED[setting.kind], call.question]);
      await call.untilArmed();
      await call.answer('Yes.');
      await call.silence(2_000);
      call.expectOnce();
    },
  );

  it.each(LINES)(
    '[T06] after %s, begun as soon as that was heard, it sends nothing either, and a yes to the next reading counts',
    async (_what, between) => {
      const call = await afterLine(between);
      await call.speak('Yes.');
      call.expectNothing();
      // The tracker that has to be told learns of the end of the question together with that of the
      // line after it. So there the yes was begun too early as well, and that is what is said.
      const early = scripted && between.overTheQuestion === true;
      expect(call.heard()).toEqual([
        (early ? TOO_EARLY : NOT_COUNTED)[setting.kind],
        call.question,
      ]);
      await call.untilArmed();
      await call.answer('Yes.');
      await call.silence(2_000);
      call.expectOnce();
    },
  );

  it.each(LINES)(
    '[T06] after %s a 1 still answers the question that waits: once',
    async (_what, between) => {
      const call = await afterLine(between);
      await call.press('1');
      await call.silence(2_000);
      call.expectOnce();
    },
  );

  /** One line of the call's own that waits until the question has its answer. */
  interface Held {
    readonly title: string;
    /** The shopper has nothing read by itself, so that the alert is told. */
    readonly readsNothing?: true;
    /** From a question heard to its end to the change of the bill. Takes note of all said before it. */
    readonly act: (call: QuestionCall) => Promise<void>;
    readonly line: RegExp;
  }
  const HELD: readonly Held[] = [
    {
      title: 'an alert about an item the caller follows',
      readsNothing: true,
      act: async (call) => {
        await followTheTea(call);
        await call.untilArmed();
        call.heard();
        call.fakes.register.setQuantity('TEA', 2);
      },
      line: /\btea\b/i,
    },
    {
      title: 'the correction of a total that was still being said as the bill changed',
      act: async (call) => {
        await call.answer(TOTAL_QUESTION);
        await call.pass(0);
        // The bill changes while the call says the total. The question was sent right after it.
        await call.player.startPlaying({ pass: call.pass });
        expect(call.heard()).toEqual([
          'Your current total is one thousand one hundred forty rupees.',
          call.question,
        ]);
        call.fakes.register.setQuantity('TEA', 2);
      },
      line: /^Your current total is one thousand three hundred rupees\.$/,
    },
  ];

  it.each(
    HELD.flatMap((held) =>
      (['yes', '1'] as const).map((answer) => [held.title, answer, held] as const),
    ),
  )(
    '[T06] %s is not said while the question waits: the first %s counts, once, and it is told once, after the line that the answer brings',
    async (_what, answer, held) => {
      const call = await armed({ ...setting, readsNothing: held.readsNothing });
      await held.act(call);
      await call.pass(2_000);
      await call.untilArmed();
      expect(call.heard(), 'between the question and its answer').toEqual([]);
      call.expectNothing();
      if (answer === 'yes') await call.answer('Yes.');
      else await call.press('1');
      call.expectOnce();
      await call.silence(12_000);
      call.expectOnce();
      const said = call.heard();
      expect(said[0]).toBe(setting.kind === 'draft' ? 'Sending your request.' : WITHDRAWN);
      expect(
        said.filter((text) => held.line.test(text)),
        'told once',
      ).toHaveLength(1);
    },
  );

  it('[T06] after "Please say yes or no." a yes counts, by voice and by key', async () => {
    for (const way of ['voice', 'key'] as const) {
      const call = await armed(setting);
      await call.silence(8_000);
      expect(call.heard()).toEqual([SAY_YES_OR_NO]);
      if (way === 'voice') await call.speak('Yes.');
      else await call.press('1');
      await call.silence(2_000);
      call.expectOnce();
    }
  });
});

describe.each(titledSettings())('[T06] %s: silence and asking again', (_title, setting) => {
  it('[T06] about five seconds after the question "Please say yes or no." is said once, and then nothing until the time is up', async () => {
    const call = await armed(setting);
    await call.pass(3_500);
    expect(call.heard()).toEqual([]);
    await call.pass(3_000);
    expect(call.heard()).toEqual([SAY_YES_OR_NO]);
    expect(call.gate(), 'the line changes nothing').toBe('armed');
    await call.silence(25_000);
    expect(call.heard()).toEqual([]);
    call.expectNothing();
    await call.silence(20_000);
    expect(call.heard()).toEqual([TIME_IS_UP[setting.kind]]);
    expect(call.gate()).toBe('none');
    await call.speak('Yes.');
    await call.press('1');
    await call.silence(3_000);
    call.expectNothing('after the time was up');
  });

  it('[T06] a sign of the caller keeps the line away for a while', async () => {
    const call = await armed(setting);
    await call.pass(3_500);
    await call.frame('callerSpeaking', { state: 'on' });
    await call.pass(2_000);
    expect(call.heard()).toEqual([]);
  });

  it('[T06] silence after an answer brings no further reading: "Please say yes or no." once, and then the time is up', async () => {
    const call = await armed(setting);
    await call.answer(TOTAL_QUESTION);
    await call.pass(500);
    expect(call.heard()).toEqual([expect.stringMatching(/^Your current total is/), call.question]);
    await call.untilArmed();
    await call.silence(7_000);
    expect(call.heard()).toEqual([SAY_YES_OR_NO]);
    await call.silence(50_000);
    expect(call.heard()).toEqual([TIME_IS_UP[setting.kind]]);
    call.expectNothing();
    expect(call.gate()).toBe('none');
  });

  it('[T06] silence after a line the call said by itself has the question itself read again once, then "Please say yes or no." once', async () => {
    const call = await ownLineSaid(setting);
    await call.hearOut();
    await call.pass(3_500);
    expect(call.heard()).toEqual([]);
    await call.pass(3_000);
    expect(call.heard(), 'the question with no line before it').toEqual([call.question]);
    await call.untilArmed();
    await call.silence(7_000);
    expect(call.heard()).toEqual([SAY_YES_OR_NO]);
    await call.silence(50_000);
    expect(call.heard().join(' ')).not.toContain(call.asks);
    call.expectNothing();
    expect(call.gate()).toBe('none');
  });

  it('[T06] the silence after such a line begins when that line has ended: the question never comes while it still plays', async () => {
    const call = await ownLineSaid(setting);
    // Longer than the line takes, and longer than the silence.
    await call.player.startPlaying({ pass: call.pass });
    await call.pass(6_000);
    expect(call.heard(), 'while the line plays').toEqual([]);
    await call.hearOut();
    await call.pass(3_500);
    expect(call.heard(), 'soon after the line').toEqual([]);
    await call.pass(3_000);
    expect(call.heard()).toEqual([call.question]);
    call.expectNothing();
  });

  /** For longer than the question waits, the cashier changes the tea every six seconds. */
  async function teaGoesOnChanging(call: QuestionCall): Promise<void> {
    for (let round = 0; round < 12; round += 1) {
      call.fakes.register.setQuantity('TEA', 2 + (round % 2));
      await call.silence(6_000);
    }
  }

  it('[T06] it ends also when the bill goes on changing with no line about it: "Please say yes or no." once, and then the time is up', async () => {
    const call = await armed({ ...setting, readsNothing: true });
    await teaGoesOnChanging(call);
    expect(call.heard()).toEqual([SAY_YES_OR_NO, TIME_IS_UP[setting.kind]]);
    call.expectNothing();
    expect(call.gate()).toBe('none');
  });

  it('[T06][F03] where every change is read, the same is said and none of them is read before the time is up: they follow it', async () => {
    const call = await armed(setting);
    const asked = call.lines().length;
    await teaGoesOnChanging(call);
    expect(call.lines().slice(asked, asked + 2)).toEqual([SAY_YES_OR_NO, TIME_IS_UP[setting.kind]]);
    expect(call.lines()[asked + 2]).toMatch(/^Tea\. (?:Two|Three) boxes now, /);
    expect(call.heardBesideTheBill()).toEqual([SAY_YES_OR_NO, TIME_IS_UP[setting.kind]]);
    call.expectNothing();
    expect(call.gate()).toBe('none');
  });

  it('[T06] "Which keys?" gets the question with the keys, and so does every reading after it, a "Repeat" too: no model, and no failure', async () => {
    const call = await armed(setting);
    const asked = call.asked.length;
    await call.answer('Which keys?');
    expect(call.heard()).toEqual([call.withKeys]);
    await call.untilArmed();
    await call.answer('Repeat that.');
    expect(call.heard()).toEqual([call.withKeys]);
    await call.untilArmed();
    expect(call.asked).toHaveLength(asked);
    call.expectNothing();
    await call.words('Yes.');
    expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.withKeys]);
    await call.untilArmed();
    await call.answer('Yes.');
    call.expectOnce();
  });

  it('[T06] after "Which keys?" an answered question about the bill ends the readings with the keys, and no failure is counted for having asked', async () => {
    const call = await armed(setting);
    await call.answer('Which keys?');
    expect(call.heard()).toEqual([call.withKeys]);
    await call.untilArmed();
    await call.answer(TOTAL_QUESTION);
    await call.pass(1_000);
    expect(call.heard()).toEqual([expect.stringMatching(/^Your current total is/), call.question]);
    await call.untilArmed();
    await call.words('Yes.');
    expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.question]);
    call.expectNothing();
  });

  it('[T06] after "Which keys?" the next question of the call has no keys again', async () => {
    const call = await armed(setting);
    await call.answer('Which keys?');
    expect(call.heard()).toEqual([call.withKeys]);
    await call.words('No.');
    await call.silence(12_000);
    call.heard();
    await call.askAnew();
    expect(call.lines().at(-1)).toBe(call.question);
    call.expectNothing();
  });
});

describe.each(titledSettings())('[T06] %s: words before the yes', (_title, setting) => {
  it('[T06] a yes while a question is still with the model sends nothing and gets the question again', async () => {
    const call = await armed(setting);
    call.reply(TOTAL_QUESTION, answerWith({ kind: 'query', field: 'total' }, 2_000));
    await call.answer(TOTAL_QUESTION);
    await call.pass(200);
    call.heard();
    await call.speak('Yes.');
    call.expectNothing();
    expect(call.heard().slice(-2)).toEqual([NOT_COUNTED[setting.kind], call.question]);
    await call.untilArmed();
    await call.answer('Yes.');
    await call.silence(1_000);
    call.expectOnce();
  });

  it('[T06] the cashier changes what the question is about: a yes begun before or after it does nothing, then or later', async () => {
    for (const begun of ['before', 'after'] as const) {
      const call = await armed(setting);
      await call.pass(FIRST_START_MS);
      if (begun === 'before') await call.frame('callerSpeaking', { state: 'on' });
      await call.pass(SPOKEN_MS);
      if (setting.kind === 'draft') call.fakes.register.setQuantity('COF-I', 3);
      else {
        const open = call.fakes.requests.sent().at(-1);
        if (open === undefined) throw new Error('No request was sent.');
        call.fakes.requests.update(open.requestId, { status: 'DECLINED', decision: 'declined' });
      }
      if (begun === 'before') await call.words('Yes.');
      else await call.speak('Yes.');
      call.expectNothing();
      await call.silence(3_000);
      await call.press('1');
      await call.silence(3_000);
      call.expectNothing();
    }
  });
});

describe.each(titledSettings(DRAFTS))('[T06] %s: a change of what is asked', (_title, setting) => {
  it('[T06] a new request in place of the one read back: the yes after it answers only the new one', async () => {
    const call = await armed(setting);
    call.reply('Remove the tea.', (context) => {
      const tea = context.candidates.find(({ label }) => /\btea\b/i.test(label));
      return answerWith(
        tea === undefined ? { kind: 'clarify' } : { kind: 'removeDraft', ref: tea.ref },
      );
    });
    await call.answer('Remove the tea.');
    await call.pass(100);
    // Begun before the new question has been heard: it answers neither.
    await call.words('Yes.');
    call.expectNothing();
    await call.untilArmed();
    expect(call.lines().at(-1)).toBe(
      'Tea, 250 g box. The bill shows one box. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
    );
    await call.answer('Yes.');
    call.expectOnce();
    const tea = call.fakes.register.line('TEA');
    expect(call.fakes.requests.sent().map(lineChange).at(-1)?.lineId).toBe(tea?.lineId);
  });

  it('[T06] the bill cannot be checked: a yes sends nothing, and no question is read from an old bill', async () => {
    const call = await asking(setting);
    call.fakes.register.setAvailability('stale');
    await call.words('Yes.');
    call.expectNothing();
    expect(call.heard().join(' ')).not.toContain(call.asks);
    await call.silence(3_000);
    call.expectNothing();
  });
});

describe.each(titledSettings())('[T06] %s: what is logged', (_title, setting) => {
  it('[T06] no transcript, no digit and no time of speech, only fixed words for the answer and its result', async () => {
    const call = await armed(setting);
    await call.words('Yep.');
    await call.untilArmed();
    await call.answer('Yeah, go ahead.');
    call.expectOnce();
    await call.hearOut();
    const logged = call.capture.textWithoutTime();
    expect(logged).not.toMatch(/\byep\b|\byeah\b|go ahead/i);
    // The playback of a line is logged with an answer too, and with no result.
    const lines = call.capture.records().filter((line) => 'answer' in line && 'result' in line);
    expect(lines.map(({ answer, result }) => [answer, result])).toEqual([
      ['yes', 'start-unknown'],
      ['yes', 'consented'],
    ]);
    for (const line of lines) {
      const values = Object.entries(line).filter(([key]) => key !== 'level' && key !== 'time');
      expect(values.filter(([, value]) => typeof value === 'number')).toEqual(
        values.filter(([key]) => key === 'pid'),
      );
    }
  });
});

/** The keys are named nowhere in the question that is read first. */
it('[T06] the first reading of each question ends with how to answer it and names no key', async () => {
  for (const [, setting] of titledSettings()) {
    const settingCall = await asking(setting satisfies Setting);
    const question = settingCall.lines().at(-1);
    expect(question).toBe(settingCall.question);
    expect(question).toMatch(
      setting.kind === 'draft'
        ? /\? Please say yes to send it, or no to cancel it\.$/
        : /\? Please say yes to withdraw it, or no to keep it\.$/,
    );
    expect(question).not.toMatch(NAMES_A_KEY);
  }
});
