import { describe, expect, it } from 'vitest';

import { sessionPrompts } from '../../templates/session-prompts.js';
import { createFailClosedPlaybackTracker } from '../playback/index.js';
import {
  MAX_INTERRUPTED_READBACKS,
  MAX_UNCERTAIN_READINGS,
  REPLAY_HOLD_LIMIT_MS,
  type GateAnswerResult,
} from '../types.js';
import {
  GUARD_MS,
  LIFE_MS,
  QUESTION,
  SUBJECTS,
  WITHHELD,
  gateHarness,
  type GateHarness,
  type GateHarnessOptions,
  type Subject,
} from './test-support.js';

/*
 * What the consent gate makes of whether the playback tracker has told anything at all of the
 * readings of a confirmation (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06): what it tells
 * the request, if the request asks as the question is read, and how often it has the question read
 * again for a caller who says yes over it. Neither has a part in what a consent needs.
 */

const UNCERTAIN = sessionPrompts.consentUncertain();
/** Every answer by which a tracker tells something of a reading. */
const TELLS = ['finished', 'not-finished', 'interrupted'] as const;

/** A confirmation just opened, with its question said and nothing known of how it plays. */
function said(subject: Subject = 'draft', options: GateHarnessOptions = {}): GateHarness {
  const h = gateHarness(subject, options);
  h.begin();
  expect(h.fresh()).toEqual([QUESTION[subject]]);
  h.know('unknown');
  return h;
}

/** The caller's voice cuts the question off, and the words are a yes. What the gate makes of it. */
function yesOverIt(h: GateHarness): GateAnswerResult {
  h.gate.interrupted('speaking');
  expect(h.current().utteranceId, 'no reading is in flight').toBeNull();
  return h.reply('yes');
}

/** The question was asked again, with this line before it, and nothing is known of that reading. */
function askedAgain(h: GateHarness, line: string): void {
  expect(h.fresh()).toEqual([line, QUESTION[h.subject]]);
  h.know('unknown');
}

describe('[T06] what a request is told as its question is read', () => {
  /** What was told at each reading, and a confirmation whose question is read `readings` times. */
  function told(answers: (h: GateHarness, reading: number) => void, readings = 4): boolean[] {
    const known: boolean[] = [];
    const h = gateHarness('draft', { onReading: (it) => known.push(it.playbackKnown()) });
    h.begin();
    for (let reading = 0; reading < readings; reading += 1) {
      h.fresh();
      answers(h, reading);
      const turn = h.turn();
      h.gate.heard(turn);
      h.gate.understood(turn, 'asked');
    }
    return known;
  }

  it('[T06] nothing is known at the first reading, nor while the tracker has only ever answered that it does not know, or failed to', () => {
    for (const answer of ['unknown', 'throws'] as const) {
      expect(
        told((h) => {
          h.know(answer);
        }),
      ).toEqual([false, false, false, false]);
    }
  });

  it.each(TELLS)(
    '[T06] any other answer (%s) for any earlier reading is something known, from the next reading on',
    (answer) => {
      for (const known of [0, 1, 2]) {
        expect(
          told((h, reading) => {
            h.know(reading === known ? answer : 'unknown');
          }),
          `for reading ${String(known + 1)}`,
        ).toEqual([0, 1, 2, 3].map((reading) => reading > known));
      }
    },
  );

  it('[T06] the tracker is asked at each reading about all of them: one of which nothing was known as it was lost can be told of later', () => {
    const lost: ReturnType<GateHarness['reading']>[] = [];
    expect(
      told((h, reading) => {
        lost.push(h.reading());
        h.know('unknown');
        if (reading === 2) h.know('interrupted', lost[0]);
      }),
    ).toEqual([false, false, false, true]);
  });

  it('[T06] what was told once is not forgotten when the tracker takes it back', () => {
    const known: boolean[] = [];
    const h = said('draft', { onReading: (it) => known.push(it.playbackKnown()) });
    h.report('finished');
    h.report('unknown');
    expect(h.gate.key('7')).toBe('reprompted');
    h.fresh();
    expect(known).toEqual([false, true]);
  });

  it('[T06] the words said in place of a question that has none are no reading, whatever the tracker tells of them', () => {
    const known: boolean[] = [];
    const h = gateHarness('draft', { onReading: (it) => known.push(it.playbackKnown()) });
    h.begin();
    h.readable = false;
    for (let time = 0; time < 2; time += 1) {
      expect(h.fresh().at(-1)).toBe(WITHHELD);
      const { id } = h.said.at(-1) ?? {};
      h.know('finished', id);
      expect(h.reply('yes')).toBe('not-armed');
    }
    h.readable = true;
    expect(h.fresh().at(-1)).toBe(QUESTION.draft);
    expect(known).toEqual([false, false, false]);
  });

  it('[T06] a new confirmation starts with nothing known, whatever was known of the one before', () => {
    const known: boolean[] = [];
    const h = said('draft', { onReading: (it) => known.push(it.playbackKnown()) });
    h.know('interrupted');
    expect(yesOverIt(h)).toBe('not-armed');
    h.fresh();
    h.begin();
    h.fresh();
    expect(known).toEqual([false, true, false]);
  });

  it('[T06] the tracker is not asked for it unless the request wants to know', () => {
    const asked: string[] = [];
    const tracker = {
      ...createFailClosedPlaybackTracker(),
      answer: (id: string) => {
        asked.push(id);
        return 'unknown' as const;
      },
    };
    const h = gateHarness('draft', { tracker });
    h.begin();
    h.fresh();
    h.gate.interrupted('utteranceEnded');
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(h.fresh()).toEqual([QUESTION.draft]);
    expect(asked).toEqual([]);
  });
});

describe('[T06] a yes said over the question, on a call that can tell nothing of its readings', () => {
  it.each(SUBJECTS)(
    '[T06] %s: the question is asked again twice in a row, with the line that the yes may have come too early; then the caller hears that nothing can come of it, at every further yes, and nothing is read by itself',
    (subject) => {
      const h = said(subject);
      const tooEarly = sessionPrompts.answerTooEarly(subject);
      for (let again = 0; again < MAX_UNCERTAIN_READINGS; again += 1) {
        expect(yesOverIt(h)).toBe('not-armed');
        askedAgain(h, tooEarly);
      }
      h.gate.interrupted('speaking');
      for (let more = 0; more < 4; more += 1) {
        expect(h.reply('yes')).toBe('not-armed');
        expect(h.fresh()).toEqual([sessionPrompts.stillUncertain(subject)]);
        h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
        expect(h.fresh(), 'no wait has it read').toEqual([]);
      }
      expect(h.over).toEqual([]);
      h.scheduler.advanceBy(LIFE_MS);
      expect(h.over, 'and it still runs out').toEqual(['expired']);
    },
  );

  it('[T06] a no still cancels then, and a 1, a 7 and the caller’s own wish still have the question read again; none of them sends anything', () => {
    const givenUp = (): GateHarness => {
      const h = said();
      for (let yes = 0; yes <= MAX_UNCERTAIN_READINGS; yes += 1) {
        yesOverIt(h);
        h.fresh();
        if (yes < MAX_UNCERTAIN_READINGS) h.know('unknown');
      }
      return h;
    };
    const cancelled = givenUp();
    expect(cancelled.reply('no')).toBe('cancelled');
    expect(cancelled.over).toEqual(['cancelled']);

    const byOne = givenUp();
    expect(byOne.gate.key('1')).toBe('reprompted');
    expect(byOne.fresh()).toEqual([UNCERTAIN, QUESTION.draft]);
    const bySeven = givenUp();
    expect(bySeven.gate.key('7')).toBe('repeating');
    expect(bySeven.fresh()).toEqual([QUESTION.draft]);
    const byWords = givenUp();
    const turn = byWords.turn();
    byWords.gate.heard(turn);
    byWords.gate.understood(turn, 'asked');
    expect(byWords.fresh()).toEqual([QUESTION.draft]);
    for (const h of [byOne, bySeven, byWords]) expect(h.over).toEqual([]);
  });

  it('[T06] it shares the limit with a yes after a question of which nothing is known and with a silence, in any order', () => {
    type Kind = (h: GateHarness) => string;
    const kinds: readonly Kind[] = [
      (h) => {
        expect(yesOverIt(h)).toBe('not-armed');
        return sessionPrompts.answerTooEarly('draft');
      },
      (h) => {
        expect(h.reply('yes')).toBe('uncertain');
        return UNCERTAIN;
      },
      (h) => {
        h.silent();
        return UNCERTAIN;
      },
    ];
    expect(MAX_UNCERTAIN_READINGS).toBe(2);
    for (const first of kinds) {
      for (const second of kinds) {
        for (const third of kinds) {
          const h = said();
          askedAgain(h, first(h));
          askedAgain(h, second(h));
          third(h);
          expect(h.fresh()).toEqual([sessionPrompts.stillUncertain('draft')]);
        }
      }
    }
  });

  it('[T06] a yes after the replays have stopped is one of them: the question was cut off each time', () => {
    const h = said();
    for (let cut = 1; cut <= MAX_INTERRUPTED_READBACKS; cut += 1) {
      h.gate.interrupted('speaking');
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      const [line] = h.fresh();
      if (cut < MAX_INTERRUPTED_READBACKS) h.know('unknown');
      else expect(line).toBe(sessionPrompts.readbackStopped());
    }
    // The first comes after the caller was told that the replays have stopped. Each later one comes
    // over a reading, and before that is said once more.
    const lines = [
      sessionPrompts.answerNotCounted('draft'),
      sessionPrompts.answerTooEarly('draft'),
    ];
    expect(lines).toHaveLength(MAX_UNCERTAIN_READINGS);
    for (const line of lines) {
      expect(h.reply('yes')).toBe('not-armed');
      askedAgain(h, line);
      h.gate.interrupted('speaking');
    }
    expect(h.reply('yes')).toBe('not-armed');
    expect(h.fresh()).toEqual([sessionPrompts.stillUncertain('draft')]);
  });

  it('[T06] once a finish is known after all, a yes after it counts, and the count has started again', () => {
    const h = said();
    for (let again = 0; again < MAX_UNCERTAIN_READINGS; again += 1) {
      yesOverIt(h);
      askedAgain(h, sessionPrompts.answerTooEarly('draft'));
    }
    h.heardToTheEnd();
    expect(h.reply('yes')).toBe('consented');
    expect(h.over).toEqual(['consented']);
  });
});

describe('[T06] a yes said over the question, on a call that has told something of a reading', () => {
  /** Every yes gets the question again: the caller only has to let it finish. */
  function neverGivesUp(h: GateHarness): void {
    for (let yes = 0; yes < 8; yes += 1) {
      expect(yesOverIt(h)).toBe('not-armed');
      askedAgain(h, sessionPrompts.answerTooEarly(h.subject));
    }
    h.heardToTheEnd();
    expect(h.reply('yes'), 'once it was heard to its end').toBe('consented');
  }

  it.each(SUBJECTS.flatMap((subject) => TELLS.map((answer) => ({ subject, answer }))))(
    '[T06] $subject, $answer for the first reading and nothing for any later one: such a yes is not counted, however many there are',
    ({ subject, answer }) => {
      const h = said(subject);
      h.know(answer);
      neverGivesUp(h);
    },
  );

  it('[T06] it is asked as the yes comes: what the tracker tells only then, of a reading long lost, counts', () => {
    const h = said();
    const first = h.reading();
    for (let again = 0; again < MAX_UNCERTAIN_READINGS; again += 1) {
      yesOverIt(h);
      askedAgain(h, sessionPrompts.answerTooEarly('draft'));
    }
    // The next such yes would be told that nothing can come of it.
    h.know('interrupted', first);
    neverGivesUp(h);
  });

  it('[T06] a finish that was taken back since has been told all the same', () => {
    const h = said();
    h.report('finished');
    h.report('unknown');
    neverGivesUp(h);
  });

  it('[T06] a yes of another kind is still within the limit: it cannot be told whether that reading was heard', () => {
    const h = said();
    h.know('interrupted');
    expect(yesOverIt(h)).toBe('not-armed');
    askedAgain(h, sessionPrompts.answerTooEarly('draft'));
    for (let again = 0; again < MAX_UNCERTAIN_READINGS; again += 1) {
      expect(h.reply('yes')).toBe('uncertain');
      askedAgain(h, UNCERTAIN);
    }
    expect(h.reply('yes')).toBe('uncertain');
    expect(h.fresh()).toEqual([sessionPrompts.stillUncertain('draft')]);
  });
});

it('[T06] whatever is known of the readings, a yes said over the question sends and withdraws nothing', () => {
  for (const subject of SUBJECTS) {
    for (const answer of ['unknown', 'throws', ...TELLS] as const) {
      const h = said(subject);
      for (let yes = 0; yes < 12; yes += 1) {
        if (h.current().utteranceId !== null) h.know(answer);
        h.gate.interrupted(yes % 2 === 0 ? 'speaking' : 'utteranceEnded');
        h.reply('yes');
        h.scheduler.advanceBy(GUARD_MS * 2);
        expect(h.fresh().length, 'the caller hears something').toBeGreaterThan(0);
      }
      expect(h.over).toEqual([]);
      h.scheduler.advanceBy(LIFE_MS);
      expect(h.over).toEqual(['expired']);
    }
  }
});
