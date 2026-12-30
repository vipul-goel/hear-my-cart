import { describe, expect, it } from 'vitest';

import { sessionPrompts } from '../../templates/session-prompts.js';
import {
  MAX_INTERRUPTED_READBACKS,
  MAX_UNCERTAIN_READINGS,
  REPLAY_HOLD_LIMIT_MS,
  type GateAnswerResult,
  type PlaybackTracker,
  type UtteranceId,
} from '../types.js';
import {
  GUARD_MS,
  LIFE_MS,
  QUESTION,
  SUBJECTS,
  gateHarness,
  type GateHarness,
  type GateHarnessOptions,
  type Subject,
} from './test-support.js';

/*
 * What the consent gate makes of a tracker that is certain that a reading is still to be heard or
 * being heard, while it answers `unknown` for it (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md,
 * T06). A yes that comes then came too early: the caller hears so, and the question again, and it is
 * not one of the readings for a doubt, of which there are only so many. That is all it changes. It
 * never makes a yes or a 1 count, and a tracker that cannot tell it changes nothing at all.
 */

type Certain = NonNullable<PlaybackTracker['stillToBeHeard']>;

/** A confirmation just opened, with its question said and `unknown` the answer about it. */
function said(subject: Subject, options: GateHarnessOptions = {}): GateHarness {
  const h = gateHarness(subject, options);
  h.begin();
  expect(h.fresh()).toEqual([QUESTION[subject]]);
  h.know('unknown');
  return h;
}

/** The lines of the gate about each kind of confirmation. */
const linesOf = (subject: Subject) => ({
  tooEarly: [sessionPrompts.answerTooEarly(subject), QUESTION[subject]],
  uncertain: [sessionPrompts.consentUncertain(subject), QUESTION[subject]],
  givenUp: [sessionPrompts.stillUncertain(subject)],
});

/** The two ways in which a yes can come over a reading that the platform goes on with. */
const WAYS: readonly {
  readonly way: string;
  readonly yes: (h: GateHarness) => GateAnswerResult;
  /** What such a yes gets when nothing is certain: the result, and which line. */
  readonly result: GateAnswerResult;
  readonly line: 'uncertain' | 'tooEarly';
}[] = [
  {
    way: 'with the reading in flight',
    yes: (h) => h.reply('yes'),
    result: 'uncertain',
    line: 'uncertain',
  },
  {
    way: 'with the reading just lost to an unfinished prompt',
    yes: (h) => {
      if (h.gate.pending()?.utteranceId !== null) h.gate.unfinishedPrompt();
      expect(h.current().utteranceId, 'no reading is in flight').toBeNull();
      return h.reply('yes');
    },
    result: 'not-armed',
    line: 'tooEarly',
  },
];
const CASES = SUBJECTS.flatMap((subject) => WAYS.map((way) => ({ subject, ...way })));

/**
 * What yeses get on a call that cannot tell more than `unknown`: the question again up to the limit,
 * and then the line that nothing can come of it, for as long as the caller goes on.
 */
function getsTheLimit(h: GateHarness, { yes, result, line }: (typeof WAYS)[number]): void {
  const lines = linesOf(h.subject);
  for (let again = 0; again < MAX_UNCERTAIN_READINGS; again += 1) {
    expect(yes(h)).toBe(result);
    expect(h.fresh()).toEqual(lines[line]);
    h.know('unknown');
  }
  for (let more = 0; more < 3; more += 1) {
    expect(yes(h)).toBe(result);
    expect(h.current().gaveUp).toBe(true);
    expect(h.fresh()).toEqual(lines.givenUp);
  }
}

describe('[T06] a yes over a reading that certainly still plays', () => {
  it.each(CASES)(
    '[T06] $subject, $way: the line that it came too early and the question again, however often, and the limit for a doubt stays whole',
    ({ subject, ...way }) => {
      let certain = true;
      const h = said(subject, { stillToBeHeard: () => certain });
      for (let yes = 0; yes < 4 * MAX_UNCERTAIN_READINGS; yes += 1) {
        expect(way.yes(h)).toBe('not-armed');
        expect(h.fresh()).toEqual(linesOf(subject).tooEarly);
        expect(h.current().gaveUp).toBeUndefined();
        h.know('unknown');
      }
      certain = false;
      getsTheLimit(h, way);
      expect(h.over).toEqual([]);
    },
  );

  it.each(CASES)(
    '[T06] $subject, $way: it takes nothing from a doubt that was counted before',
    ({ subject, ...way }) => {
      for (let doubts = 1; doubts <= MAX_UNCERTAIN_READINGS; doubts += 1) {
        let certain = false;
        const h = said(subject, { stillToBeHeard: () => certain });
        for (let doubt = 0; doubt < doubts; doubt += 1) {
          h.silent();
          expect(h.fresh()).toEqual(linesOf(subject).uncertain);
          h.know('unknown');
        }
        certain = true;
        for (let yes = 0; yes < 3; yes += 1) {
          expect(way.yes(h)).toBe('not-armed');
          expect(h.fresh()).toEqual(linesOf(subject).tooEarly);
          h.know('unknown');
        }
        certain = false;
        for (let doubt = doubts; doubt < MAX_UNCERTAIN_READINGS; doubt += 1) {
          h.silent();
          expect(h.fresh()).toEqual(linesOf(subject).uncertain);
          h.know('unknown');
        }
        h.silent();
        expect(h.fresh()).toEqual(linesOf(subject).givenUp);
      }
    },
  );

  it.each(CASES)(
    '[T06] $subject, $way: only an answer after the new reading counts, and then once',
    ({ subject, ...way }) => {
      for (const answer of ['yes', '1'] as const) {
        const h = said(subject, { stillToBeHeard: () => true });
        for (let yes = 0; yes < 3; yes += 1) {
          expect(way.yes(h)).toBe('not-armed');
          h.fresh();
          h.know('unknown');
        }
        expect(h.current().state).toBe('reading');
        h.scheduler.advanceBy(GUARD_MS);
        expect(h.current().state, 'nothing has armed it').toBe('reading');
        h.heardToTheEnd();
        expect(answer === 'yes' ? h.reply('yes') : h.gate.key('1')).toBe('consented');
        expect(h.gate.pending()).toBeNull();
        expect(h.reply('yes')).toBe('not-pending');
        h.gate.key('1');
        expect(h.over).toEqual(['consented']);
      }
    },
  );

  it.each(SUBJECTS)(
    '[T06] %s: with the reading in flight it goes by that reading alone, and once it was lost by any reading of the confirmation',
    (subject) => {
      for (const { way, yes, result, line } of WAYS) {
        const lost = way !== WAYS[0]?.way;
        let certain: UtteranceId | null = null;
        const h = said(subject, { stillToBeHeard: (id) => id === certain });
        const first = h.reading();
        h.gate.key('7');
        expect(h.fresh()).toEqual(linesOf(subject).uncertain);
        h.know('unknown');

        // An earlier reading of it still plays, and the one in flight is not certain.
        certain = first;
        expect(yes(h), way).toBe(lost ? 'not-armed' : 'uncertain');
        expect(h.fresh(), way).toEqual(linesOf(subject)[line]);
        h.know('unknown');

        // Only the line said before the reading does.
        const before = h.said.at(-2)?.id ?? null;
        expect(before).not.toBe(first);
        certain = before;
        const again = MAX_UNCERTAIN_READINGS - (lost ? 0 : 1);
        for (let doubt = 0; doubt < again; doubt += 1) {
          expect(yes(h), way).toBe(result);
          expect(h.fresh(), way).toEqual(linesOf(subject)[line]);
          h.know('unknown');
        }
        yes(h);
        expect(h.fresh(), way).toEqual(linesOf(subject).givenUp);
      }
    },
  );

  it('[T06] a reading of the confirmation before is none of this one', () => {
    for (const subject of SUBJECTS) {
      let certain: UtteranceId | null = null;
      const h = said(subject, { stillToBeHeard: (id) => id === certain });
      certain = h.reading();
      h.begin();
      expect(h.fresh()).toEqual([QUESTION[subject]]);
      h.know('unknown');
      const [, lost] = WAYS;
      if (lost !== undefined) getsTheLimit(h, lost);
    }
  });

  it('[T06] what the request is told as its question is read stays as it is: nothing is known of any reading', () => {
    for (const { yes } of WAYS) {
      const known: boolean[] = [];
      const h = said('draft', {
        stillToBeHeard: () => true,
        onReading: (reading) => known.push(reading.playbackKnown()),
      });
      for (let time = 0; time < 3; time += 1) {
        yes(h);
        h.fresh();
        h.know('unknown');
      }
      expect(known).toEqual([false, false, false, false]);
    }
  });
});

describe('[T06] once the gate has given up', () => {
  it.each(CASES)(
    '[T06] $subject, $way: a yes gets what it got before, though the reading certainly still plays, and that is not asked',
    ({ subject, ...way }) => {
      let certain = false;
      const asked: UtteranceId[] = [];
      const h = said(subject, {
        stillToBeHeard: (id) => {
          asked.push(id);
          return certain;
        },
      });
      getsTheLimit(h, way);
      certain = true;
      asked.length = 0;
      for (let yes = 0; yes < 4; yes += 1) {
        expect(way.yes(h)).toBe(way.result);
        expect(h.current().gaveUp).toBe(true);
        expect(h.fresh()).toEqual(linesOf(subject).givenUp);
      }
      expect(asked).toEqual([]);
      expect(h.over).toEqual([]);
    },
  );
});

describe('[T06] a tracker that cannot tell whether a reading still plays', () => {
  const failing: Certain = () => {
    throw new Error('the tracker failed');
  };
  const NOT_TRUE: readonly unknown[] = [
    false,
    undefined,
    null,
    0,
    1,
    '',
    'true',
    {},
    [true],
    new Boolean(true),
    Promise.resolve(true),
  ];
  const TRACKERS: readonly { readonly name: string; readonly options: GateHarnessOptions }[] = [
    { name: 'has no way to tell', options: {} },
    { name: 'fails when it is asked', options: { stillToBeHeard: failing } },
    ...NOT_TRUE.map((value, index) => ({
      name: `gives a value that is not true (${String(index + 1)} of ${String(NOT_TRUE.length)})`,
      options: { stillToBeHeard: () => value as boolean },
    })),
    {
      name: 'has something else in its place',
      options: { stillToBeHeard: true as unknown as Certain },
    },
  ];

  it.each(TRACKERS)(
    '[T06] one that $name: the line, the limit and the giving up are as they were',
    ({ options }) => {
      for (const { subject, ...way } of CASES) {
        const h = said(subject, options);
        getsTheLimit(h, way);
        expect(h.errors).toEqual([]);
        h.scheduler.advanceBy(LIFE_MS);
        expect(h.over).toEqual(['expired']);
      }
    },
  );
});

describe('[T06] where the gate asks whether a reading still plays', () => {
  /** A confirmation whose tracker is certain of everything, and what it was asked about. */
  const watched = (): { h: GateHarness; asked: UtteranceId[] } => {
    const asked: UtteranceId[] = [];
    const h = gateHarness('draft', {
      stillToBeHeard: (id) => {
        asked.push(id);
        return true;
      },
    });
    h.begin();
    expect(h.fresh()).toEqual([QUESTION.draft]);
    return { h, asked };
  };

  it('[T06] not for a key, a silence, a no, other words or an interruption, which do what they did', () => {
    const { uncertain, givenUp } = linesOf('draft');
    const ACTS: readonly {
      readonly what: string;
      readonly act: (h: GateHarness) => unknown;
      readonly gives?: unknown;
      readonly says: readonly string[];
      readonly over?: readonly string[];
    }[] = [
      { what: 'a 1', act: (h) => h.gate.key('1'), gives: 'reprompted', says: uncertain },
      { what: 'a 7', act: (h) => h.gate.key('7'), gives: 'reprompted', says: uncertain },
      {
        what: 'a 2',
        act: (h) => h.gate.key('2'),
        gives: 'cancelled',
        says: [],
        over: ['cancelled'],
      },
      {
        what: 'a no',
        act: (h) => h.reply('no'),
        gives: 'cancelled',
        says: [],
        over: ['cancelled'],
      },
      {
        what: 'a silence',
        act: (h) => {
          h.silent();
        },
        says: uncertain,
      },
      {
        what: 'a silence at the limit',
        act: (h) => {
          for (let time = 0; time < MAX_UNCERTAIN_READINGS; time += 1) {
            h.silent();
            expect(h.fresh()).toEqual(uncertain);
            h.know('unknown');
          }
          h.silent();
        },
        says: givenUp,
      },
      {
        what: 'other words',
        act: (h) => {
          h.gate.heard(h.turn());
        },
        says: [],
      },
      {
        what: 'an interruption, and the wait after it',
        act: (h) => {
          h.gate.interrupted('speaking');
          h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
        },
        says: [QUESTION.draft],
      },
      {
        what: 'an unfinished prompt, and the wait after it',
        act: (h) => {
          h.gate.unfinishedPrompt();
          h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
        },
        says: [QUESTION.draft],
      },
    ];
    for (const { what, act, gives, says, over = [] } of ACTS) {
      const { h, asked } = watched();
      h.know('unknown');
      expect(act(h), what).toBe(gives);
      expect(h.fresh(), what).toEqual(says);
      expect(h.over, what).toEqual(over);
      expect(asked, what).toEqual([]);
    }
  });

  it('[T06] nor for a yes about a reading of which the tracker answers anything but unknown', () => {
    for (const { yes } of WAYS) {
      for (const answer of ['not-finished', 'interrupted', 'finished'] as const) {
        const { h, asked } = watched();
        h.know(answer);
        expect(yes(h)).toBe('not-armed');
        expect(asked).toEqual([]);
        expect(h.over).toEqual([]);
      }
    }
  });

  it('[T06] nor for a yes to a question that was heard to its end, or of which that was taken back', () => {
    const { h, asked } = watched();
    h.heardToTheEnd();
    expect(h.reply('yes')).toBe('consented');
    expect(asked).toEqual([]);

    const back = watched();
    back.h.heardToTheEnd();
    back.h.know('unknown');
    expect(back.h.reply('yes')).toBe('uncertain');
    expect(back.h.fresh()).toEqual(linesOf('draft').uncertain);
    expect(back.asked).toEqual([]);
    expect(back.h.over).toEqual([]);
  });

  it('[T06] a yes after the replays have stopped hears that it did not count, and not that it came too early', () => {
    const h = said('draft', { stillToBeHeard: () => true });
    for (let cut = 1; cut <= MAX_INTERRUPTED_READBACKS; cut += 1) {
      h.gate.interrupted('speaking');
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      const [line] = h.fresh();
      if (cut < MAX_INTERRUPTED_READBACKS) h.know('unknown');
      else expect(line).toBe(sessionPrompts.readbackStopped());
    }
    expect(h.reply('yes')).toBe('not-armed');
    expect(h.fresh()).toEqual([sessionPrompts.answerNotCounted('draft'), QUESTION.draft]);
  });
});

describe('[T06] a tracker that calls back into the gate as it is asked whether a reading still plays', () => {
  /** A call whose tracker does this, once, the first time it is asked, and then answers this. */
  const callingBack = (
    subject: Subject,
    act: (h: GateHarness) => void,
    answers: boolean,
  ): { h: GateHarness; acted: () => boolean } => {
    let acted = false;
    const h = said(subject, {
      stillToBeHeard: () => {
        if (!acted) {
          acted = true;
          act(h);
        }
        return answers;
      },
    });
    return { h, acted: () => acted };
  };
  const EACH = CASES.flatMap((one) => [true, false].map((answers) => ({ ...one, answers })));

  it.each(EACH)(
    '[T06] $subject, $way, answering $answers: a confirmation that this ends is over, and nothing is said or read for it',
    ({ subject, yes, answers }) => {
      const ENDS: readonly {
        readonly over: string;
        readonly act: (h: GateHarness) => void;
      }[] = [
        { over: 'cancelled', act: (h) => void h.gate.key('2') },
        { over: 'cancelled', act: (h) => void h.reply('no') },
        { over: 'expired', act: (h) => void h.scheduler.advanceBy(LIFE_MS) },
        {
          over: 'callEnded',
          act: (h) => {
            h.gate.stop('ending');
          },
        },
      ];
      for (const { over, act } of ENDS) {
        const { h, acted } = callingBack(subject, act, answers);
        expect(yes(h), over).toBe('stale');
        expect(acted()).toBe(true);
        expect(h.over).toEqual([over]);
        expect(h.gate.pending()).toBeNull();
        h.scheduler.advanceBy(LIFE_MS);
        expect(h.fresh(), over).toEqual([]);
        expect(h.over).toEqual([over]);
        expect(h.errors).toEqual([]);
      }
    },
  );

  it.each(EACH)(
    '[T06] $subject, $way, answering $answers: a confirmation opened by this is left as it was opened',
    ({ subject, yes, answers }) => {
      let opened: unknown = null;
      const { h } = callingBack(
        subject,
        (call) => {
          opened = call.begin();
        },
        answers,
      );
      expect(yes(h)).toBe('stale');
      expect(h.over).toEqual(['replaced']);
      expect(h.gate.pending()).toEqual(opened);
      expect(h.fresh()).toEqual([QUESTION[subject]]);
      h.heardToTheEnd();
      expect(h.gate.key('1')).toBe('consented');
      expect(h.over).toEqual(['replaced', 'consented']);
    },
  );

  it.each(EACH)(
    '[T06] $subject, $way, answering $answers: a 1, a 7, a yes, a silence, an unfinished prompt or a finish from inside sends nothing, and only an answer after the next whole reading counts',
    ({ subject, yes, answers }) => {
      const ACTS: readonly ((h: GateHarness) => void)[] = [
        (h) => void h.gate.key('1'),
        (h) => void h.gate.key('7'),
        (h) => void h.reply('yes'),
        (h) => {
          h.silent();
        },
        (h) => {
          h.gate.unfinishedPrompt();
        },
        (h) => {
          const reading = h.said.at(-1)?.id;
          h.report('finished', reading);
          h.scheduler.advanceBy(GUARD_MS);
          h.gate.key('5');
        },
      ];
      for (const [index, act] of ACTS.entries()) {
        const { h, acted } = callingBack(subject, act, answers);
        expect(['not-armed', 'uncertain'], String(index)).toContain(yes(h));
        expect(acted()).toBe(true);
        expect(h.over, String(index)).toEqual([]);
        expect(h.current().state, String(index)).toBe('reading');
        expect(h.fresh().at(-1), String(index)).toBe(QUESTION[subject]);
        h.gate.key('1');
        expect(h.over, String(index)).toEqual([]);
        h.fresh();
        h.heardToTheEnd();
        expect(h.gate.key('1'), String(index)).toBe('consented');
        expect(h.over).toEqual(['consented']);
        expect(h.errors).toEqual([]);
      }
    },
  );
});
