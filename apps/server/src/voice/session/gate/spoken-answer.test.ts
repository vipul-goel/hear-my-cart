import { describe, expect, it } from 'vitest';

import { sessionPrompts } from '../../templates/session-prompts.js';
import {
  GATE_ANSWER_RESULTS,
  MAX_INTERRUPTED_READBACKS,
  MAX_UNCERTAIN_READINGS,
  READ_AGAIN_REASONS,
  type Confirmation,
  type GateAnswerResult,
  type SpeechStart,
  type YesNoAnswer,
} from '../types.js';
import {
  CHANGED,
  GUARD_MS,
  LIFE_MS,
  QUESTION,
  QUIET_MS,
  SUBJECTS,
  WITHHELD,
  gateHarness,
  type GateHarness,
  type Subject,
} from './test-support.js';

/*
 * What the consent gate does with a spoken yes or no (docs/FEATURES.md, sections 6.5 and 6.8, F05;
 * docs/TEST_PLAN.md, T06), for a request to send and for one to withdraw. The words themselves are
 * judged elsewhere: here an answer is a yes, a no or unclear, with what is known of when it was said
 * and of what the call said last.
 */

/** Every answer of the tracker by which it is not certain that the question was heard to its end. */
const NOT_FINISHED = ['unknown', 'not-finished', 'interrupted', 'throws'] as const;

const began = (start: SpeechStart) => (): SpeechStart => start;
/** A yes said after some other line of the call. */
const notLast = { questionLast: () => false };

/** A confirmation just opened, with its question not sent yet. */
function opened(subject: Subject): GateHarness {
  const h = gateHarness(subject);
  h.begin();
  return h;
}

/** The question was heard to its end, and the gate is armed. */
function armed(subject: Subject): GateHarness {
  const h = opened(subject);
  h.heardToTheEnd();
  return h;
}

/**
 * The line for a yes that did not count, by its result. A yes that found the gate not armed came too
 * early, but for the two states in which it came over no reading (`overNone`).
 */
const notCountedLine = (result: GateAnswerResult, subject: Subject, overNone: boolean): string => {
  if (result === 'uncertain') return sessionPrompts.consentUncertain(subject);
  const tooEarly =
    result === 'began-early' || result === 'start-unknown' || (result === 'not-armed' && !overNone);
  return tooEarly
    ? sessionPrompts.answerTooEarly(subject)
    : sessionPrompts.answerNotCounted(subject);
};

/**
 * A yes has just sent and withdrawn nothing: the caller hears why, then the question again. Nothing
 * else of the confirmation has changed, and only an answer after the new reading counts.
 */
function expectAskedAgain(
  h: GateHarness,
  result: GateAnswerResult,
  before: Confirmation,
  overNone = false,
): void {
  expect(h.over, 'nothing is over').toEqual([]);
  const now = h.current();
  expect(now, 'the same confirmation').toEqual({
    ...before,
    state: 'reading',
    utteranceId: now.utteranceId,
  });
  expect(now.utteranceId, 'a new reading').not.toBe(before.utteranceId);
  expect(h.fresh()).toEqual([notCountedLine(result, h.subject, overNone), QUESTION[h.subject]]);
}

/** The yes that did not count is not kept: nothing comes of it, and the next one after the question does. */
function expectOnlyAFreshYesCounts(h: GateHarness): void {
  h.scheduler.advanceBy(GUARD_MS * 2);
  expect(h.gate.key('1'), 'a 1 before the question was heard').toBe('discarded');
  h.heardToTheEnd();
  h.scheduler.advanceBy(QUIET_MS * 2);
  expect(h.over, 'the earlier yes stays without effect').toEqual([]);
  expect(h.current().state).toBe('armed');
  expect(h.reply('yes')).toBe('consented');
  expect(h.over).toEqual(['consented']);
}

/** Every state a pending confirmation can be in, and what a clear yes comes to there. */
const STATES: readonly {
  readonly name: string;
  readonly bring: (h: GateHarness) => void;
  readonly yes: GateAnswerResult;
  /** No reading is said or about to be said again by itself, so a yes came over none. */
  readonly overNone?: true;
}[] = [
  { name: 'its question not sent yet', bring: () => undefined, yes: 'not-armed' },
  { name: 'its question being said', bring: (h) => h.fresh(), yes: 'not-armed' },
  {
    name: 'its question said, with no way to tell whether it was heard',
    bring: (h) => {
      h.fresh();
      h.report('unknown');
    },
    yes: 'uncertain',
  },
  {
    name: 'its question heard, inside the guard window',
    bring: (h) => {
      h.fresh();
      h.report('finished');
      h.scheduler.advanceBy(GUARD_MS - 1);
    },
    yes: 'not-armed',
  },
  {
    name: 'its question heard, and inside the guard window an unfinished prompt',
    bring: (h) => {
      h.fresh();
      h.report('finished');
      h.gate.unfinishedPrompt();
      h.scheduler.advanceBy(GUARD_MS - 1);
    },
    yes: 'not-armed',
  },
  {
    name: 'its question heard, and an unfinished prompt inside the guard window, which is over',
    bring: (h) => {
      h.fresh();
      h.report('finished');
      h.gate.unfinishedPrompt();
      h.scheduler.advanceBy(GUARD_MS);
    },
    yes: 'consented',
  },
  {
    name: 'its question heard',
    bring: (h) => {
      h.heardToTheEnd();
    },
    yes: 'consented',
  },
  {
    name: 'its question heard, and that taken back since',
    bring: (h) => {
      h.heardToTheEnd();
      h.report('unknown');
    },
    yes: 'uncertain',
  },
  {
    name: 'its question heard, and earlier words not worked out yet',
    bring: (h) => {
      h.heardToTheEnd();
      h.gate.heard(h.turn());
    },
    yes: 'held',
  },
  {
    name: 'its question heard, and something else said since',
    bring: (h) => {
      h.heardToTheEnd();
      h.sayOther();
    },
    yes: 'not-last-said',
  },
  {
    name: 'its question cut off, and not read again yet',
    bring: (h) => {
      h.fresh();
      h.gate.interrupted('utteranceEnded');
    },
    yes: 'not-armed',
  },
  {
    name: 'its question cut off as often as it is read again',
    bring: (h) => {
      for (let cut = 0; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
        h.fresh();
        h.gate.interrupted('utteranceEnded');
        h.scheduler.advanceBy(QUIET_MS);
      }
      expect(h.fresh()).toEqual([sessionPrompts.readbackStopped(h.subject)]);
    },
    yes: 'not-armed',
    overNone: true,
  },
  {
    name: 'its question with no words',
    bring: (h) => {
      h.readable = false;
      expect(h.fresh()).toEqual([WITHHELD]);
      h.readable = true;
    },
    yes: 'not-armed',
    overNone: true,
  },
];

describe('[T06] a clear spoken yes', () => {
  it.each(SUBJECTS)(
    '[T06] %s: begun after the question was heard to its end, it consents, once; what follows is no longer the gate’s',
    (subject) => {
      const h = armed(subject);
      const before = h.current();
      expect(h.reply('yes')).toBe('consented');
      expect(h.over).toEqual(['consented']);
      expect(h.gate.pending()).toBeNull();
      expect(h.fresh(), 'the gate itself says nothing of it').toEqual([]);

      expect(h.reply('yes'), 'the same answer once more').toBe('not-pending');
      expect(h.reply('no'), 'a no after it').toBe('not-pending');
      expect(h.gate.key('1'), 'a 1 after it').toBe('not-pending');
      h.scheduler.advanceBy(LIFE_MS);
      expect(h.over).toEqual(['consented']);
      expect(h.fresh()).toEqual([]);
      expect(before.state).toBe('armed');
    },
  );

  it('[T06] it is handed on as a 1 is: the consumed confirmation, with its reading, its target version and its call', () => {
    const kept: Confirmation[] = [];
    for (const answer of ['1', 'yes'] as const) {
      const h = gateHarness('draft', {
        onOver: (_h, _kind, confirmation) => kept.push(confirmation),
      });
      h.begin();
      h.heardToTheEnd();
      if (answer === '1') h.gate.key('1');
      else h.reply('yes');
      expect(h.over).toEqual(['consented']);
    }
    expect(kept[0]).toEqual(kept[1]);
    expect(kept[1]).toMatchObject({ state: 'consumed', utteranceId: 'u1', targetVersion: 5 });
  });

  it('[T06] the moment it is asked about is the end of the guard window after the whole reading, when the tracker cannot say more, and the question the one that armed the gate', () => {
    const h = opened('draft');
    const reading = h.reading();
    h.fresh();
    const finishedAt = h.scheduler.now();
    h.report('finished');
    // The timer that arms the gate is late: the moment is the same.
    h.clockAheadMs = GUARD_MS + 200;
    expect(h.reply('yes')).toBe('consented');
    expect(new Set(h.asked.moments)).toEqual(new Set([finishedAt + GUARD_MS]));
    expect(new Set(h.asked.readings)).toEqual(new Set([reading]));
  });

  it.each(SUBJECTS)(
    '[T06] %s: whatever it falls short of, nothing is sent; the caller hears that and the question again, and only a yes after that counts',
    (subject) => {
      const short: readonly [GateAnswerResult, (h: GateHarness) => GateAnswerResult][] = [
        ['began-early', (h) => h.reply('yes', { began: began('early') })],
        ['start-unknown', (h) => h.reply('yes', { began: began('unknown') })],
        ['not-last-said', (h) => h.reply('yes', notLast)],
        [
          'held',
          (h) => {
            h.gate.heard(h.turn());
            return h.reply('yes');
          },
        ],
        [
          'uncertain',
          (h) => {
            h.know('unknown');
            return h.reply('yes');
          },
        ],
      ];
      for (const [result, answer] of short) {
        const h = armed(subject);
        const before = h.current();
        expect(answer(h), result).toBe(result);
        expectAskedAgain(h, result, before);
        expectOnlyAFreshYesCounts(h);
      }
    },
  );

  it.each(SUBJECTS.flatMap((subject) => STATES.map((state) => ({ subject, ...state }))))(
    '[T06] $subject, $name: $yes',
    ({ subject, bring, yes, overNone }) => {
      const h = opened(subject);
      bring(h);
      const before = h.current();
      expect(h.reply('yes')).toBe(yes);
      if (yes === 'consented') {
        expect(h.over).toEqual(['consented']);
        return;
      }
      expectAskedAgain(h, yes, before, overNone);
      // The question was read again at once: no wait after the caller's speech reads it once more.
      h.scheduler.advanceBy(QUIET_MS * 2);
      expect(h.fresh()).toEqual([]);
      expectOnlyAFreshYesCounts(h);
    },
  );

  it.each(SUBJECTS.flatMap((subject) => STATES.map((state) => ({ subject, ...state }))))(
    '[T06] $subject, $name: a yes that is not known to have begun in time sends nothing, however late it comes, and the caller hears that and the question again',
    ({ subject, bring, yes, overNone }) => {
      for (const lateMs of [0, 2_600, 3_100, 30_000]) {
        const h = opened(subject);
        bring(h);
        h.scheduler.advanceBy(lateMs);
        h.fresh();
        const before = h.current();
        const result = h.reply('yes', { began: began('unknown') });
        // The state can have changed by itself in that time. Without that its reason goes first.
        if (lateMs === 0) {
          const later = yes === 'consented' || yes === 'not-last-said';
          expect(result).toBe(later ? 'start-unknown' : yes);
        }
        expect(result, String(lateMs)).not.toBe('consented');
        expectAskedAgain(h, result, before, overNone);
      }
    },
  );

  it('[T06] while the question has no words, a yes gets the words said in its place, and does not count', () => {
    const h = opened('draft');
    h.readable = false;
    expect(h.fresh()).toEqual([WITHHELD]);
    for (let said = 0; said < 5; said += 1) {
      expect(h.reply('yes')).toBe('not-armed');
      expect(h.fresh()).toEqual([sessionPrompts.answerNotCounted('draft'), WITHHELD]);
    }
    expect(h.over).toEqual([]);
    h.readable = true;
    expect(h.reply('yes')).toBe('not-armed');
    expect(h.fresh()).toEqual([sessionPrompts.answerNotCounted('draft'), QUESTION.draft]);
  });

  it.each(NOT_FINISHED)(
    '[T06] a finish that was taken back (%s) counts for nothing, found as the yes comes and found again right before the consent',
    (answer) => {
      for (const subject of SUBJECTS) {
        const asItComes = armed(subject);
        const before = asItComes.current();
        asItComes.know(answer);
        expect(asItComes.reply('yes')).toBe('uncertain');
        expectAskedAgain(asItComes, 'uncertain', before);
        expectOnlyAFreshYesCounts(asItComes);

        const whileRead = armed(subject);
        const then = whileRead.current();
        whileRead.onTargetRead = () => {
          whileRead.onTargetRead = () => undefined;
          whileRead.know(answer);
        };
        expect(whileRead.reply('yes')).toBe('uncertain');
        expectAskedAgain(whileRead, 'uncertain', then);
        expectOnlyAFreshYesCounts(whileRead);
      }
    },
  );

  it('[T06] something else said while the target is read leaves a yes without effect; a 1 is not asked about it', () => {
    const h = armed('draft');
    const before = h.current();
    h.onTargetRead = () => {
      h.onTargetRead = () => undefined;
      h.sayOther();
    };
    expect(h.reply('yes')).toBe('not-last-said');
    expectAskedAgain(h, 'not-last-said', before);

    const byKey = armed('draft');
    byKey.sayOther();
    expect(byKey.gate.key('1')).toBe('consented');
  });

  it('[T06] a target that changed, or is gone, ends the confirmation: nothing is sent, and the gate says nothing of its own', () => {
    for (const subject of SUBJECTS) {
      for (const version of [CHANGED, null]) {
        const h = armed(subject);
        h.version = version;
        expect(h.reply('yes')).toBe('stale');
        expect(h.over).toEqual(['targetChanged']);
        expect(h.fresh()).toEqual([]);
        expect(h.reply('yes')).toBe('not-pending');
      }
    }
  });

  it('[T06] a target that cannot be read counts as changed', () => {
    const h = armed('draft');
    h.onTargetRead = () => {
      throw new Error('the register is gone');
    };
    expect(h.reply('yes')).toBe('stale');
    expect(h.over).toEqual(['targetChanged']);
  });

  it('[T06] a confirmation that ends while its target is read consents to nothing', () => {
    const h = armed('draft');
    h.onTargetRead = () => {
      h.gate.end('laneReset');
    };
    expect(h.reply('yes')).toBe('stale');
    expect(h.over).toEqual(['laneReset']);
    expect(h.fresh()).toEqual([]);
  });

  it('[T06] a yes at the last moment counts, and one as the time is up does not, also when it runs out while the target is read', () => {
    const inTime = armed('draft');
    inTime.scheduler.advanceBy(inTime.current().expiresAt - inTime.scheduler.now() - 1);
    expect(inTime.reply('yes')).toBe('consented');

    for (const answer of ['yes', 'no', 'unclear'] as const) {
      const late = armed('draft');
      late.clockAheadMs = late.current().expiresAt - late.scheduler.now();
      expect(late.reply(answer), answer).toBe('not-pending');
      expect(late.over, answer).toEqual(['expired']);
      expect(late.fresh(), answer).toEqual([]);
    }

    const slow = armed('draft');
    const left = slow.current().expiresAt - slow.scheduler.now();
    slow.onTargetRead = () => {
      slow.clockAheadMs = left;
    };
    expect(slow.reply('yes')).toBe('not-pending');
    expect(slow.over).toEqual(['expired']);
    expect(slow.fresh()).toEqual([]);
  });

  it('[T06] a yes that the gate was offered for one reading does not count for a later one that armed the gate while the target was read', () => {
    const h = armed('draft');
    h.onTargetRead = () => {
      h.onTargetRead = () => undefined;
      expect(h.gate.key('7')).toBe('repeating');
      h.heardToTheEnd();
    };
    expect(h.reply('yes')).toBe('not-armed');
    expect(h.over).toEqual([]);

    const byKey = armed('draft');
    byKey.onTargetRead = () => {
      byKey.onTargetRead = () => undefined;
      expect(byKey.gate.key('7')).toBe('repeating');
      byKey.heardToTheEnd();
    };
    expect(byKey.gate.key('1')).toBe('discarded');
    expect(byKey.over).toEqual([]);
  });

  it('[T06] when it falls short of more than one thing, the first of a fixed order is given, and the caller hears one line for it', () => {
    const h = armed('draft');
    h.gate.heard(h.turn());
    h.know('unknown');
    expect(h.reply('yes', { began: began('early'), ...notLast }), 'all of them').toBe('uncertain');
    expect(h.fresh()).toHaveLength(2);

    const held = armed('draft');
    held.gate.heard(held.turn());
    expect(held.reply('yes', { began: began('early'), ...notLast })).toBe('held');
    const early = armed('draft');
    early.version = CHANGED;
    expect(early.reply('yes', { began: began('early'), ...notLast })).toBe('began-early');
    const unknown = armed('draft');
    expect(unknown.reply('yes', { began: began('unknown'), ...notLast })).toBe('start-unknown');
    const notLastSaid = armed('draft');
    notLastSaid.version = CHANGED;
    expect(notLastSaid.reply('yes', notLast)).toBe('not-last-said');
    expect(notLastSaid.over, 'the changed target is found at the next answer').toEqual([]);
  });

  it('[T06] what cannot be told, or is not said in the words agreed on, counts against it', () => {
    const fails = (): never => {
      throw new Error('cannot be told');
    };
    const word = (value: unknown) => (): never => value as never;
    const cases: readonly [GateAnswerResult, Parameters<GateHarness['reply']>[1]][] = [
      ['start-unknown', { began: fails }],
      ['start-unknown', { began: word('later') }],
      ['start-unknown', { began: word(undefined) }],
      ['start-unknown', { began: word(true) }],
      ['not-last-said', { questionLast: fails }],
      ['not-last-said', { questionLast: word('yes') }],
      ['not-last-said', { questionLast: word(1) }],
      ['not-last-said', { questionLast: word(undefined) }],
    ];
    for (const [result, given] of cases) {
      const h = armed('draft');
      expect(h.reply('yes', given)).toBe(result);
      expect(h.over).toEqual([]);
    }
  });

  it('[T06] a hold by its own turn is none, and a hold by another ends with the question read again', () => {
    const own = armed('draft');
    const turn = own.turn();
    own.gate.heard(turn);
    expect(own.reply('yes', { turn })).toBe('consented');

    const other = armed('draft');
    const earlier = other.turn();
    other.gate.heard(earlier);
    expect(other.reply('yes')).toBe('held');
    other.heardToTheEnd();
    expect(other.gate.key('1'), 'nothing holds it any more').toBe('consented');
  });

  it('[T06] a yes and then a 1: a 1 right after a yes that did not count comes too early, and after one that did it is no key of the gate', () => {
    const early = armed('withdrawal');
    expect(early.reply('yes', { began: began('early') })).toBe('began-early');
    expect(early.gate.key('1')).toBe('discarded');
    early.heardToTheEnd();
    expect(early.gate.key('1')).toBe('consented');
    expect(early.over).toEqual(['consented']);
  });

  it('[T06] a yes said before a new question was read is no answer to that one, whatever the older one was', () => {
    const h = armed('draft');
    // Another request replaces the first, as when the caller asks for another change.
    h.begin();
    expect(h.over).toEqual(['replaced']);
    expect(h.reply('yes'), 'before the new question is said').toBe('not-armed');
    expect(h.fresh()).toEqual([sessionPrompts.answerTooEarly('draft'), QUESTION.draft]);
    expect(h.over).toEqual(['replaced']);
    h.heardToTheEnd();
    expect(
      h.reply('yes', { began: (moment) => (moment <= h.scheduler.now() ? 'early' : 'after') }),
    ).toBe('began-early');
    expect(h.over).toEqual(['replaced']);
  });

  it('[T06] every reason in a row: no number of yeses that do not count adds up to one that does', () => {
    const h = armed('draft');
    for (let round = 0; round < 6; round += 1) {
      expect(h.reply('yes', { began: began('early') })).toBe('began-early');
      h.heardToTheEnd();
      expect(h.reply('yes', notLast)).toBe('not-last-said');
      expect(h.reply('yes')).toBe('not-armed');
      h.heardToTheEnd();
    }
    expect(h.over).toEqual([]);
    expect(h.current().interruptions, 'none of it is an interruption').toBe(0);
  });
});

describe('[T06] a clear spoken no', () => {
  it.each(SUBJECTS.flatMap((subject) => STATES.map((state) => ({ subject, ...state }))))(
    '[T06] $subject, $name: cancelled, whoever holds it and whenever it began',
    ({ subject, bring }) => {
      for (const start of ['after', 'early', 'unknown'] as const) {
        const h = opened(subject);
        bring(h);
        h.gate.heard(h.turn());
        expect(h.reply('no', { began: began(start), ...notLast })).toBe('cancelled');
        expect(h.over).toEqual(['cancelled']);
        expect(h.gate.pending()).toBeNull();
        expect(h.fresh(), 'the gate says nothing, and drops what waited').toEqual([]);
        h.scheduler.advanceBy(LIFE_MS);
        expect(h.over, 'once').toEqual(['cancelled']);
        expect(h.fresh()).toEqual([]);
        expect(h.reply('no')).toBe('not-pending');
        expect(h.reply('yes')).toBe('not-pending');
        expect(h.gate.key('1')).toBe('not-pending');
      }
    },
  );

  it('[T06] a yes and then a no: after a yes that did not count, the no cancels before the question was heard again', () => {
    const h = armed('draft');
    expect(h.reply('yes', { began: began('early') })).toBe('began-early');
    expect(h.reply('no')).toBe('cancelled');
    expect(h.over).toEqual(['cancelled']);
    expect(h.fresh()).toEqual([]);
  });

  it('[T06] it needs nothing of what a yes needs, and asks for none of it', () => {
    const h = armed('draft');
    h.know('throws');
    h.version = CHANGED;
    expect(h.reply('no')).toBe('cancelled');
    expect(h.asked).toEqual({ moments: [], readings: [] });
  });
});

describe('[T06] an unclear answer', () => {
  it.each(SUBJECTS.flatMap((subject) => STATES.map((state) => ({ subject, ...state }))))(
    '[T06] $subject, $name: it changes nothing in the gate, which says nothing',
    ({ subject, bring }) => {
      const h = opened(subject);
      bring(h);
      h.fresh();
      const before = h.current();
      expect(h.reply('unclear')).toBe('unclear');
      expect(h.gate.pending()).toEqual(before);
      expect(h.fresh()).toEqual([]);
      expect(h.over).toEqual([]);
    },
  );

  it('[T06] what is no answer at all is unclear, and an armed question stays armed for a 1 and a yes', () => {
    const h = armed('draft');
    for (const answer of ['maybe', '', undefined, null, true, 1]) {
      expect(h.reply(answer as unknown as YesNoAnswer)).toBe('unclear');
    }
    expect(h.reply('yes')).toBe('consented');
  });
});

describe('[T06] nothing pending', () => {
  it('[T06] no answer is the gate’s: before a question, and after it is over', () => {
    const h = gateHarness();
    for (const answer of ['yes', 'no', 'unclear'] as const) {
      expect(h.reply(answer)).toBe('not-pending');
    }
    expect(h.over).toEqual([]);
    expect(h.fresh()).toEqual([]);
    expect(h.asked).toEqual({ moments: [], readings: [] });

    h.begin();
    h.heardToTheEnd();
    h.gate.stop('ending');
    expect(h.reply('yes')).toBe('not-pending');
    expect(h.over).toEqual(['callEnded']);
  });
});

describe('[T06] a yes when it cannot be told whether the question was heard', () => {
  const UNCERTAIN = sessionPrompts.consentUncertain();

  it.each(SUBJECTS)(
    '[T06] %s: the question is read again twice in a row; then the caller hears that nothing can come of it, at every further yes, and nothing is read',
    (subject) => {
      const h = opened(subject);
      const givenUp = sessionPrompts.stillUncertain(subject);
      h.fresh();
      h.report('unknown');
      for (let again = 0; again < MAX_UNCERTAIN_READINGS; again += 1) {
        expect(h.reply('yes')).toBe('uncertain');
        expect(h.fresh()).toEqual([sessionPrompts.consentUncertain(subject), QUESTION[subject]]);
        h.report('unknown');
      }
      for (let more = 0; more < 4; more += 1) {
        expect(h.reply('yes')).toBe('uncertain');
        expect(h.fresh()).toEqual([givenUp]);
        h.scheduler.advanceBy(QUIET_MS);
        expect(h.fresh()).toEqual([]);
      }
      expect(h.over).toEqual([]);
      h.scheduler.advanceBy(LIFE_MS);
      expect(h.over, 'and it still runs out').toEqual(['expired']);
    },
  );

  it('[T06] once a finish is known after all, a yes after it counts, and the count starts again', () => {
    const h = opened('draft');
    h.fresh();
    h.report('unknown');
    for (let said = 0; said <= MAX_UNCERTAIN_READINGS; said += 1) {
      h.reply('yes');
      h.fresh();
      if (said < MAX_UNCERTAIN_READINGS) h.report('unknown');
    }
    // The reading that was still being said when the call gave up has finished.
    h.heardToTheEnd();
    expect(h.reply('yes', { began: began('early') }), 'the finish stands: it is no doubt').toBe(
      'began-early',
    );
    expect(h.fresh()).toEqual([sessionPrompts.answerTooEarly('draft'), QUESTION.draft]);
    h.report('unknown');
    for (let again = 0; again < MAX_UNCERTAIN_READINGS; again += 1) {
      expect(h.reply('yes')).toBe('uncertain');
      expect(h.fresh()).toEqual([UNCERTAIN, QUESTION.draft]);
      h.report('unknown');
    }
    expect(h.reply('yes')).toBe('uncertain');
    expect(h.fresh()).toEqual([sessionPrompts.stillUncertain('draft')]);
  });

  it('[T06] after the call has given up, a no still cancels, a 1 and a 7 still have the question read again, and neither sends anything', () => {
    const givenUp = (): GateHarness => {
      const h = opened('draft');
      h.fresh();
      h.report('unknown');
      for (let said = 0; said <= MAX_UNCERTAIN_READINGS; said += 1) {
        h.reply('yes');
        h.fresh();
        if (said < MAX_UNCERTAIN_READINGS) h.report('unknown');
      }
      h.report('unknown');
      return h;
    };
    const cancelled = givenUp();
    expect(cancelled.reply('no')).toBe('cancelled');
    expect(cancelled.over).toEqual(['cancelled']);
    for (const key of ['1', '7'] as const) {
      const h = givenUp();
      expect(h.gate.key(key)).toBe('reprompted');
      expect(h.fresh()).toEqual([UNCERTAIN, QUESTION.draft]);
      expect(h.over).toEqual([]);
    }
  });

  it.each(SUBJECTS)(
    '[T06] %s: what the gate tells of the confirmation says that it has given up, from then until a reading is known to have finished and at no other time',
    (subject) => {
      const h = opened(subject);
      h.fresh();
      expect(h.current(), 'just opened').not.toHaveProperty('gaveUp');
      h.report('unknown');
      for (let again = 0; again < MAX_UNCERTAIN_READINGS; again += 1) {
        expect(h.reply('yes')).toBe('uncertain');
        h.report('unknown');
        expect(h.current(), 'read again for a doubt').not.toHaveProperty('gaveUp');
      }
      expect(h.reply('yes')).toBe('uncertain');
      expect(h.fresh().at(-1)).toBe(sessionPrompts.stillUncertain(subject));
      expect(h.current().gaveUp, 'given up').toBe(true);
      expect(Object.isFrozen(h.current())).toBe(true);

      // A key still has the question read again, and nothing is known of that reading yet.
      expect(h.gate.key('7')).toBe('reprompted');
      expect(h.current().gaveUp, 'read again for a key').toBe(true);
      expect(h.current().state).toBe('reading');

      h.heardToTheEnd();
      expect(h.current(), 'heard to its end').not.toHaveProperty('gaveUp');
      expect(h.current().state).toBe('armed');
      expect(h.reply('yes'), 'and a yes counts again').toBe('consented');
      expect(h.over, 'once').toEqual(['consented']);
    },
  );

  it('[T06] a no after the gate has given up ends the confirmation, and none is told of from then on', () => {
    const h = opened('draft');
    h.fresh();
    h.report('unknown');
    for (let said = 0; said <= MAX_UNCERTAIN_READINGS; said += 1) {
      h.reply('yes');
      if (said < MAX_UNCERTAIN_READINGS) h.report('unknown');
    }
    expect(h.current().gaveUp).toBe(true);
    expect(h.reply('no')).toBe('cancelled');
    expect(h.over).toEqual(['cancelled']);
    expect(h.gate.pending()).toBeNull();
  });
});

describe('[T06] words worked out by the call flow that have the question read again', () => {
  it.each(SUBJECTS.flatMap((subject) => STATES.map((state) => ({ subject, ...state }))))(
    '[T06] $subject, $name: for words that asked for nothing, for words that got an answer, and for the question in another form, it is read at once as a new reading',
    ({ subject, bring }) => {
      for (const reason of ['unclear', 'answered', 'asked'] as const) {
        const h = opened(subject);
        bring(h);
        h.fresh();
        const before = h.current();
        const turn = h.turn();
        h.gate.heard(turn);
        h.gate.understood(turn, reason);
        const now = h.current();
        expect(now).toEqual({ ...before, state: 'reading', utteranceId: now.utteranceId });
        expect(now.utteranceId).not.toBe(before.utteranceId);
        expect(h.fresh(), 'the question alone').toEqual([QUESTION[subject]]);
        h.scheduler.advanceBy(QUIET_MS * 2);
        expect(h.fresh(), 'once').toEqual([]);
        expect(h.over).toEqual([]);
        expectOnlyAFreshYesCounts(h);
      }
    },
  );

  it('[T06] a repeat does what a 7 does in every state', () => {
    for (const { name, bring } of STATES) {
      const byWords = opened('draft');
      bring(byWords);
      byWords.fresh();
      const turn = byWords.turn();
      byWords.gate.heard(turn);
      byWords.gate.understood(turn, 'repeat');

      const byKey = opened('draft');
      bring(byKey);
      byKey.fresh();
      byKey.gate.key('7');

      expect(byWords.current(), name).toEqual(byKey.current());
      expect(byWords.fresh(), name).toEqual(byKey.fresh());
      byWords.scheduler.advanceBy(QUIET_MS);
      byKey.scheduler.advanceBy(QUIET_MS);
      expect(byWords.fresh(), `${name}, after a wait`).toEqual(byKey.fresh());
    }
  });

  it('[T06] once for the caller’s words, and only by the turn that holds the confirmation while it is current', () => {
    const h = armed('draft');
    const reads = (): boolean => h.fresh().length > 0;
    const stale = h.turn();
    for (const reason of READ_AGAIN_REASONS) {
      h.gate.understood(stale, reason);
      expect(reads(), 'nothing holds it').toBe(false);
    }
    h.gate.heard(stale);
    const current = h.turn();
    h.gate.understood(stale, 'unclear');
    expect(reads(), 'the turn that holds it is over').toBe(false);
    h.gate.understood(current, 'unclear');
    expect(reads(), 'the current turn does not hold it').toBe(false);
    expect(h.current().state).toBe('armed');

    h.gate.heard(current);
    h.gate.understood(current, 'later' as never);
    expect(reads(), 'no reason that is known').toBe(false);
    expect(h.gate.key('1'), 'the hold is over all the same').toBe('consented');
  });

  it('[T06] a second report of the same words reads nothing more, nor does one after the time is up', () => {
    const h = armed('draft');
    const turn = h.turn();
    h.gate.heard(turn);
    h.gate.understood(turn, 'unclear');
    expect(h.fresh()).toEqual([QUESTION.draft]);
    h.gate.understood(turn, 'unclear');
    expect(h.fresh()).toEqual([]);

    const late = armed('draft');
    const last = late.turn();
    late.gate.heard(last);
    late.clockAheadMs = LIFE_MS;
    for (const reason of READ_AGAIN_REASONS) late.gate.understood(last, reason);
    expect(late.fresh()).toEqual([]);
  });

  it('[T06] once the call has given up telling whether the question was heard, words that asked for nothing, or that got an answer, have none read; the caller’s own wish for it has', () => {
    for (const reason of READ_AGAIN_REASONS) {
      const h = opened('draft');
      h.fresh();
      h.report('unknown');
      for (let said = 0; said <= MAX_UNCERTAIN_READINGS; said += 1) {
        h.reply('yes');
        h.fresh();
        if (said < MAX_UNCERTAIN_READINGS) h.report('unknown');
      }
      const turn = h.turn();
      h.gate.heard(turn);
      h.gate.understood(turn, reason);
      const wished = reason === 'asked' || reason === 'repeat';
      expect(h.fresh().includes(QUESTION.draft), reason).toBe(wished);
      expect(h.over).toEqual([]);
    }
  });
});

it('[T06] every result of a spoken answer is given for a request to send and for one to withdraw', () => {
  for (const subject of SUBJECTS) {
    const answered = (bring: (h: GateHarness) => void, answer: YesNoAnswer): GateAnswerResult => {
      const h = opened(subject);
      bring(h);
      return h.reply(answer);
    };
    const heard = (h: GateHarness): void => {
      h.heardToTheEnd();
    };
    const from = (start: SpeechStart): GateAnswerResult =>
      armed(subject).reply('yes', { began: began(start) });
    const given: GateAnswerResult[] = [
      gateHarness(subject).reply('yes'),
      answered(heard, 'unclear'),
      answered(heard, 'no'),
      answered(heard, 'yes'),
      answered(() => undefined, 'yes'),
      ...STATES.map(({ bring }) => answered(bring, 'yes')),
      from('early'),
      from('unknown'),
      answered((h) => {
        h.heardToTheEnd();
        h.version = CHANGED;
      }, 'yes'),
    ];
    expect([...new Set(given)].sort()).toEqual([...GATE_ANSWER_RESULTS].sort());
  }
});
