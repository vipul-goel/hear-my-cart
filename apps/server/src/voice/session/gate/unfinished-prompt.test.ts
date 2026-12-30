import { describe, expect, it } from 'vitest';

import { sessionPrompts } from '../../templates/session-prompts.js';
import { DTMF_KEYS } from '../../twilio/types.js';
import {
  MAX_INTERRUPTED_READBACKS,
  READ_AGAIN_REASONS,
  REPLAY_HOLD_LIMIT_MS,
  type Confirmation,
  type GateAnswerResult,
  type InterruptionSignal,
  type SpeechStart,
  type UtteranceId,
} from '../types.js';
import {
  CHANGED,
  GUARD_MS,
  LIFE_MS,
  QUESTION,
  QUIET_MS,
  SUBJECTS,
  VERSION,
  gateHarness,
  type Answering,
  type GateHarness,
  type Subject,
} from './test-support.js';

/*
 * An unfinished prompt as the gate hears of it (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md,
 * T06). It costs the confirmation the reading in flight, in the guard window of a question that was
 * heard to its end as well: every key and a no then get what they get after any interruption, and the
 * question is read again. A yes alone can still be about the question that was heard, until the gate
 * says something more or anything else comes between the two.
 */

/** The question was heard to its end, and this much of the guard window has passed. */
function inGuardWindow(subject: Subject, ms: number): GateHarness {
  const h = gateHarness(subject);
  h.begin();
  h.fresh();
  h.report('finished');
  h.scheduler.advanceBy(ms);
  expect(h.current().state).toBe('reading');
  return h;
}

/** The reading in flight was lost and counted as one interrupted readback; nothing was sent. */
function expectLost(h: GateHarness, before: Confirmation): void {
  expect(h.current()).toEqual({
    ...before,
    state: 'reading',
    utteranceId: null,
    interruptions: before.interruptions + 1,
  });
  h.scheduler.advanceBy(GUARD_MS);
  expect(h.current().state, 'and it never arms the gate').toBe('reading');
  expect(h.over).toEqual([]);
}

const PLACES = [0, 1, GUARD_MS / 2, GUARD_MS - 1] as const;

/* ------------------------------------------------------------------------------------------ *
 * What a 1, a 2 and a no get, written out
 * ------------------------------------------------------------------------------------------ */

/**
 * A time in milliseconds after the question was reported heard. `300-` is the end of the guard window
 * as well, but ahead of the gate's own timer for it.
 */
type When = `${number}` | '300-';
const msOf = (when: When): number => Number.parseInt(when, 10);

/**
 * What a 1 gets, as in the table of whole calls (call/guard-window.test.ts): what comes between it and
 * the unfinished prompt; its result; every line said, with when; the count of interrupted readbacks;
 * and the plays that this is so for. `299>1000` has the unfinished prompt at 299 ms and the 1 at 1,000 ms.
 * What comes between them comes 100 ms after the prompt, or right before the 1 when that is sooner.
 *
 * Every value is what the gate did when it took an unfinished prompt for an interruption and knew
 * nothing more of it.
 */
type Between = 'nothing' | 'other words' | 'a yes too soon';
type Row = readonly [Between, result: string, said: readonly string[], lost: number, plays: string];
const FOR_A_ONE: readonly Row[] = [
  ['nothing', 'discarded', ['5000 question'], 1, '0>299 0>300- 0>300 0>301 0>1000 0>4999'],
  ['nothing', 'discarded', ['5150 question'], 1, '150>299 150>300- 150>300 150>301 150>5149'],
  ['nothing', 'discarded', ['5299 question'], 1, '299>299 299>300- 299>300 299>301 299>5298'],
  ['nothing', 'discarded', ['5300 question'], 1, '300->300- 300->300 300->301 300->5299'],
  ['nothing', 'consented', [], 0, '300>300 300>301 300>5299 301>301 301>5300'],

  ['other words', 'discarded', ['1600 question'], 1, '0>299 0>300- 0>300 0>301 0>1000 0>1599'],
  ['other words', 'discarded', ['1750 question'], 1, '150>299 150>300- 150>300 150>301 150>1749'],
  ['other words', 'discarded', ['1799 question'], 1, '299>299'],
  ['other words', 'discarded', ['1800 question'], 1, '299>300- 299>300 300->300- 300->300'],
  ['other words', 'discarded', ['1801 question'], 1, '299>301 300->301'],
  ['other words', 'discarded', ['1899 question'], 1, '299>1000 299>1898'],
  ['other words', 'discarded', ['1900 question'], 1, '300->1000 300->1899'],
  ['other words', 'held', ['300 not counted', '300 question'], 0, '300>300'],
  ['other words', 'held', ['301 not counted', '301 question'], 0, '300>301 301>301'],
  ['other words', 'held', ['1899 not counted', '1899 question'], 0, '300>1899'],
  ['other words', 'held', ['1900 not counted', '1900 question'], 0, '301>1900'],

  // The question has been read again by then, and that reading still plays.
  ['a yes too soon', 'discarded', ['100 too early', '100 question'], 1, '0>299 0>300 0>4999'],
  ['a yes too soon', 'discarded', ['250 too early', '250 question'], 1, '150>299 150>300 150>5149'],
  ['a yes too soon', 'discarded', ['299 too early', '299 question'], 1, '299>299'],
  [
    'a yes too soon',
    'discarded',
    ['300 too early', '300 question'],
    1,
    '299>300- 299>300 300->300- 300->300',
  ],
  ['a yes too soon', 'discarded', ['301 too early', '301 question'], 1, '299>301 300->301'],
  ['a yes too soon', 'discarded', ['399 too early', '399 question'], 1, '299>1000 299>5298'],
  ['a yes too soon', 'discarded', ['400 too early', '400 question'], 1, '300->1000 300->5299'],
  ['a yes too soon', 'discarded', ['300 too early', '300 question'], 0, '300>300'],
  ['a yes too soon', 'discarded', ['301 too early', '301 question'], 0, '300>301 301>301'],
  ['a yes too soon', 'discarded', ['401 too early', '401 question'], 0, '301>1000 301>5300'],
];

const TABLE = FOR_A_ONE.flatMap(([between, result, said, lost, plays]) =>
  plays.split(' ').map((play) => {
    const [from, answer] = play.split('>') as [When, When];
    const soonest = Math.min(msOf(from) + 100, msOf(answer));
    const comes: When = soonest === msOf(answer) ? answer : `${soonest}`;
    return { name: `${play}, ${between}`, between, result, said, lost, from, answer, comes };
  }),
);

/** Plays one row to the gate, with what gives the answer, and lets time go on until 6.5 s. */
function play(
  subject: Subject,
  { between, from, answer, comes }: (typeof TABLE)[number],
  give: (h: GateHarness) => string,
): { result: string; said: string[]; lost: number; over: readonly string[] } {
  const h = gateHarness(subject);
  h.begin();
  h.fresh();
  const heardAt = h.scheduler.now();
  let result = '';
  let lost = 0;
  const steps: [When, (h: GateHarness) => void][] = [[from, () => h.gate.unfinishedPrompt()]];
  if (between === 'other words') {
    steps.push([
      comes,
      () => {
        h.gate.interrupted('utteranceEnded');
        h.gate.heard(h.turn());
      },
    ]);
  }
  if (between === 'a yes too soon') {
    steps.push([comes, () => void h.reply('yes', { began: () => 'early' })]);
  }
  steps.push([
    answer,
    () => {
      result = give(h);
    },
  ]);
  const put = (ahead: boolean): void => {
    for (const [when, act] of steps) {
      if (when.endsWith('-') !== ahead) continue;
      h.scheduler.schedule(msOf(when), () => {
        act(h);
        lost = h.gate.pending()?.interruptions ?? lost;
      });
    }
  };
  put(true);
  h.report('finished');
  put(false);
  const names = new Map([
    [QUESTION[subject], 'question'],
    [sessionPrompts.answerTooEarly(subject), 'too early'],
    [sessionPrompts.answerNotCounted(subject), 'not counted'],
  ]);
  const said: string[] = [];
  for (let timers = 0; timers < 100; timers += 1) {
    const next = h.scheduler.nextDeadline();
    if (next === undefined || next > heardAt + 6_500) break;
    h.scheduler.advanceTo(next);
    for (const line of h.fresh()) said.push(`${String(next - heardAt)} ${names.get(line) ?? line}`);
  }
  return { result, said, lost, over: h.over };
}

describe('[T06] a 1, a 2 and a no after an unfinished prompt in or at the end of the guard window', () => {
  it.each(SUBJECTS)(
    '[T06] %s: a 1 gets the same as after any interruption, in every line said, in when it is said, and in the count',
    (subject) => {
      expect(new Set(TABLE.map(({ name }) => name)).size).toBe(TABLE.length);
      for (const row of TABLE) {
        const { result, said, lost } = row;
        expect(
          play(subject, row, (h) => h.gate.key('1')),
          row.name,
        ).toEqual({ result, said, lost, over: result === 'consented' ? ['consented'] : [] });
      }
    },
  );

  it.each(SUBJECTS)('[T06] %s: a 2 and a no cancel, and nothing more is said', (subject) => {
    for (const row of TABLE) {
      // What was said before the answer came was said for the yes before it.
      const said = row.said.filter((line) => Number.parseInt(line, 10) < msOf(row.answer));
      const cancelled = { result: 'cancelled', said, lost: row.lost, over: ['cancelled'] };
      expect(
        play(subject, row, (h) => h.gate.key('2')),
        row.name,
      ).toEqual(cancelled);
      expect(
        play(subject, row, (h) => h.reply('no')),
        row.name,
      ).toEqual(cancelled);
    }
  });

  it('[T06] with a timer that runs late, after the guard window, it is no different: the reading is lost, and a 1 is discarded', () => {
    for (const subject of SUBJECTS) {
      const h = inGuardWindow(subject, 100);
      h.clockAheadMs = GUARD_MS;
      h.gate.unfinishedPrompt();
      const { state, utteranceId, interruptions } = h.current();
      expect({ state, utteranceId, interruptions }).toEqual({
        state: 'reading',
        utteranceId: null,
        interruptions: 1,
      });
      expect(h.gate.key('1')).toBe('discarded');
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
      expect(h.fresh()).toEqual([]);
      h.scheduler.advanceBy(1);
      expect(h.fresh()).toEqual([QUESTION[subject]]);
      expect(h.over).toEqual([]);
    }
  });

  it('[T06] three of them, each with a 1 after it: each 1 is discarded, and after the third the readings stop', () => {
    for (const subject of SUBJECTS) {
      const h = gateHarness(subject);
      h.begin();
      for (let lost = 1; lost <= MAX_INTERRUPTED_READBACKS; lost += 1) {
        expect(h.fresh()).toEqual([QUESTION[subject]]);
        h.report('finished');
        h.scheduler.advanceBy(GUARD_MS - 1);
        h.gate.unfinishedPrompt();
        h.scheduler.advanceBy(GUARD_MS);
        expect(h.gate.key('1')).toBe('discarded');
        expect(h.current()).toMatchObject({ utteranceId: null, interruptions: lost });
        h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - GUARD_MS);
      }
      expect(h.fresh()).toEqual([sessionPrompts.readbackStopped(subject)]);
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS * 2);
      expect(h.fresh()).toEqual([]);
      expect(h.over).toEqual([]);
    }
  });
});

describe('[T06] an unfinished prompt that finds the question not heard to its end', () => {
  it('[T06] once the tracker no longer answers finished, told or not, it cuts in, and no yes is about that reading', () => {
    for (const answer of ['unknown', 'not-finished', 'interrupted', 'throws'] as const) {
      const silently = inGuardWindow('draft', 100);
      const before = silently.current();
      const reading = silently.reading();
      silently.know(answer);
      silently.gate.unfinishedPrompt();
      expectLost(silently, before);
      // Not even when the tracker says once more that it finished.
      silently.report('finished', reading);
      expect(silently.reply('yes'), answer).toBe('not-armed');
      expect(silently.over).toEqual([]);
    }
    for (const answer of ['unknown', 'not-finished', 'throws'] as const) {
      const told = inGuardWindow('draft', 100);
      const before = told.current();
      told.report(answer);
      told.gate.unfinishedPrompt();
      expectLost(told, before);
      expect(told.reply('yes'), answer).toBe('not-armed');
    }
  });

  it('[T06] a finish that the gate was never told of has no guard window: it cuts in, and no yes is about that reading', () => {
    const h = gateHarness();
    h.begin();
    h.fresh();
    h.know('finished');
    const before = h.current();
    h.gate.unfinishedPrompt();
    expectLost(h, before);
    expect(h.reply('yes')).toBe('not-armed');
    expect(h.over).toEqual([]);
  });
});

describe('[T06] a yes after an unfinished prompt in the guard window', () => {
  /** The words of the question and of how to answer it, with the question over a second before. */
  const SINCE_MS = 1_000;
  const words = (subject: Subject): string => `${QUESTION[subject]} Say yes or no.`;
  /** The unfinished prompt came this long into the guard window, and the reading is lost. */
  const prompted = (subject: Subject, ms = 150, knowsTheQuestion = true): GateHarness => {
    let heardAt = 0;
    const h = gateHarness(subject, {
      words: () => words(subject),
      ...(knowsTheQuestion ? { playedUpTo: () => heardAt - SINCE_MS } : {}),
    });
    h.begin();
    h.fresh();
    h.scheduler.advanceBy(3_000);
    heardAt = h.scheduler.now();
    h.report('finished');
    h.scheduler.advanceBy(ms);
    h.gate.unfinishedPrompt();
    expect(h.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 1 });
    return h;
  };
  /** Nothing was sent, and the question comes again after this line. */
  const expectAskedAgain = (h: GateHarness, line: 'too early' | 'not counted'): void => {
    expect(h.over).toEqual([]);
    expect(h.fresh()).toEqual([
      line === 'too early'
        ? sessionPrompts.answerTooEarly(h.subject)
        : sessionPrompts.answerNotCounted(h.subject),
      words(h.subject),
    ]);
  };

  it.each(SUBJECTS)(
    '[T06] %s: is held to the end of the question itself, or of the whole message when that is all that is known, with the guard window',
    (subject) => {
      for (const known of [true, false]) {
        const h = prompted(subject, 150, known);
        const heardAt = h.scheduler.now() - 150;
        h.scheduler.advanceBy(GUARD_MS);
        const moment = heardAt + GUARD_MS - (known ? SINCE_MS : 0);
        const reading = h.said.at(-1)?.id;
        expect(h.reply('yes', { began: (at) => (at === moment ? 'after' : 'early') })).toBe(
          'consented',
        );
        expect(h.asked.moments).toEqual([moment]);
        expect(new Set(h.asked.readings), 'and it is about that reading').toEqual(
          new Set([reading]),
        );
        expect(h.over).toEqual(['consented']);
      }
    },
  );

  it.each(SUBJECTS)(
    '[T06] %s: with nothing between them counts once, and the reading that was to come is never said',
    (subject) => {
      const reported: Confirmation[] = [];
      const h = gateHarness(subject, {
        onOver: (_, __, confirmation) => {
          reported.push(confirmation);
        },
      });
      h.begin();
      h.fresh();
      h.report('finished');
      const reading = h.reading();
      h.gate.unfinishedPrompt();
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
      expect(h.current(), 'what is remembered is not shown').toMatchObject({
        state: 'reading',
        utteranceId: null,
      });
      expect(h.reply('yes')).toBe('consented');
      expect(reported).toEqual([
        expect.objectContaining({ state: 'consumed', utteranceId: reading, interruptions: 1 }),
      ]);
      for (let waited = 0; waited < 5; waited += 1) {
        h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
        expect(h.fresh()).toEqual([]);
        expect(h.gate.key('1')).toBe('not-pending');
        expect(h.reply('yes')).toBe('not-pending');
      }
      expect(h.over).toEqual(['consented']);
      expect(h.scheduler.pendingCount(), 'no timer of the gate is left').toBe(0);
    },
  );

  it.each(SUBJECTS)(
    '[T06] %s: in the guard window it finds the gate not armed, and from its end on it is judged, also when a timer runs late',
    (subject) => {
      const inside = prompted(subject, 0);
      inside.scheduler.advanceBy(GUARD_MS - 1);
      expect(inside.reply('yes')).toBe('not-armed');
      expectAskedAgain(inside, 'too early');

      const at = prompted(subject, 0);
      at.scheduler.advanceBy(GUARD_MS);
      expect(at.reply('yes')).toBe('consented');

      // The prompt itself came once the window was over, but before the timer of the gate had run.
      const late = inGuardWindow(subject, 100);
      late.clockAheadMs = GUARD_MS;
      late.gate.unfinishedPrompt();
      expect(late.reply('yes')).toBe('consented');
    },
  );

  it.each(SUBJECTS)(
    '[T06] %s: one that does not count gets the line for that and the question again, and only an answer after that reading counts',
    (subject) => {
      const CASES: readonly {
        readonly start: SpeechStart;
        readonly result: GateAnswerResult;
      }[] = [
        { start: 'early', result: 'began-early' },
        { start: 'unknown', result: 'start-unknown' },
      ];
      for (const { start, result } of CASES) {
        const h = prompted(subject);
        h.scheduler.advanceBy(GUARD_MS);
        expect(h.reply('yes', { began: () => start })).toBe(result);
        expect(h.current()).toMatchObject({ state: 'reading', interruptions: 1 });
        expect(h.gate.key('1'), 'a 1 before the question was heard again').toBe('discarded');
        expect(h.reply('yes'), 'and a second yes').toBe('not-armed');
        expect(h.over).toEqual([]);
        h.fresh();
        h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS * 2);
        expect(h.fresh(), 'the wait of the prompt is over with the yes').toEqual([]);
        h.heardToTheEnd();
        expect(h.reply('yes')).toBe('consented');
        expect(h.over).toEqual(['consented']);
      }
    },
  );

  it('[T06] a second unfinished prompt takes nothing from it, in the guard window and after it', () => {
    for (const ms of [0, 100, GUARD_MS, 2_000]) {
      const h = prompted('draft', 0);
      h.scheduler.advanceBy(ms);
      h.gate.unfinishedPrompt();
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
      expect(h.current().interruptions, 'and is no second interruption').toBe(1);
      expect(h.reply('yes'), String(ms)).toBe('consented');
    }
  });

  /** What ends what is remembered, as soon as it happens, whenever that is. */
  const ENDS_IT: readonly {
    readonly what: string;
    readonly happens: (h: GateHarness, lost: UtteranceId) => void;
  }[] = [
    {
      what: 'the finish taken back',
      happens: (h, lost) => {
        h.report('unknown', lost);
      },
    },
    {
      what: 'the finish taken back, and reported once more',
      happens: (h, lost) => {
        h.report('unknown', lost);
        h.report('finished', lost);
      },
    },
    {
      what: 'the reading reported as cut off',
      happens: (h, lost) => {
        h.report('interrupted', lost);
      },
    },
    {
      what: 'a finish that the tracker no longer gives, and told nobody of',
      happens: (h, lost) => {
        h.know('not-finished', lost);
      },
    },
    {
      what: 'a tracker that fails to answer',
      happens: (h, lost) => {
        h.know('throws', lost);
      },
    },
    {
      what: 'an interruption, with the tracker still answering finished',
      happens: (h) => {
        h.gate.interrupted('speaking');
      },
    },
    {
      what: 'an interruption with no signal, as a flow may report it',
      happens: (h) => {
        h.gate.interrupted();
      },
    },
    {
      what: 'one with a signal nobody knows',
      happens: (h) => {
        h.gate.interrupted('unfinished' as InterruptionSignal);
      },
    },
    {
      what: 'a 1, which is discarded',
      happens: (h) => {
        expect(h.gate.key('1')).toBe('discarded');
      },
    },
    {
      what: 'a 7, which is discarded',
      happens: (h) => {
        expect(h.gate.key('7')).toBe('discarded');
      },
    },
    {
      what: 'the caller asking to hear it again',
      happens: (h) => {
        const turn = h.turn();
        h.gate.heard(turn);
        h.gate.understood(turn, 'repeat');
      },
    },
  ];

  it.each(SUBJECTS.flatMap((subject) => ENDS_IT.map((row) => ({ subject, ...row }))))(
    '[T06] $subject: sends nothing after $what, in the guard window or after it',
    ({ subject, happens }) => {
      for (const ms of [0, 100, GUARD_MS, 2_000]) {
        const h = prompted(subject, 0);
        const lost = h.said.at(-1)?.id as UtteranceId;
        h.scheduler.advanceBy(ms);
        happens(h, lost);
        h.scheduler.advanceBy(GUARD_MS);
        expect(h.fresh()).toEqual([]);
        expect(h.reply('yes'), `${String(ms)} ms after the prompt`).toBe('not-armed');
        expectAskedAgain(h, 'too early');
      }
    },
  );

  it.each(SUBJECTS)(
    '[T06] %s: sends nothing after the end of an utterance or a platform error in the guard window; after it, each does as much as to an armed gate',
    (subject) => {
      const THINGS: readonly ((h: GateHarness, lost: UtteranceId) => void)[] = [
        (h) => {
          h.gate.interrupted('utteranceEnded');
        },
        (h, lost) => {
          h.gate.refused(lost);
        },
      ];
      for (const happens of THINGS) {
        for (const [ms, result] of [
          [0, 'not-armed'],
          [GUARD_MS - 1, 'not-armed'],
          [GUARD_MS, 'consented'],
          [1_000, 'consented'],
        ] as const) {
          const h = prompted(subject, 0);
          h.scheduler.advanceBy(ms);
          happens(h, h.said.at(-1)?.id as UtteranceId);
          h.scheduler.advanceBy(GUARD_MS);
          expect(h.reply('yes'), String(ms)).toBe(result);
          if (result === 'not-armed') expectAskedAgain(h, 'too early');
        }
      }
    },
  );

  it.each(SUBJECTS)(
    '[T06] %s: once the question is queued again, sent or not, a yes is about that reading alone',
    (subject) => {
      for (const sent of [false, true]) {
        const h = prompted(subject, 0);
        h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
        if (sent) expect(h.fresh()).toEqual([words(subject)]);
        expect(h.reply('yes')).toBe('not-armed');
        expectAskedAgain(h, 'too early');
        h.heardToTheEnd();
        expect(h.reply('yes')).toBe('consented');
      }
    },
  );

  it.each(SUBJECTS)(
    '[T06] %s: is never about the question of a new confirmation that has taken the place of the one before, sent or not',
    (subject) => {
      for (const sent of [false, true]) {
        const h = prompted(subject, 0);
        h.scheduler.advanceBy(GUARD_MS);
        h.begin();
        expect(h.over).toEqual(['replaced']);
        if (sent) expect(h.fresh()).toEqual([words(subject)]);
        expect(h.reply('yes')).toBe('not-armed');
        expect(h.over, 'and nothing was sent for either').toEqual(['replaced']);
        h.heardToTheEnd();
        expect(h.reply('yes')).toBe('consented');
        expect(h.over).toEqual(['replaced', 'consented']);
      }
    },
  );

  it.each(SUBJECTS)(
    '[T06] %s: sends nothing once the readings have stopped with that prompt, before the caller is told so and after',
    (subject) => {
      for (const waitMs of [GUARD_MS, REPLAY_HOLD_LIMIT_MS]) {
        const h = prompted(subject, 0);
        for (let lost = 2; lost <= MAX_INTERRUPTED_READBACKS; lost += 1) {
          h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
          expect(h.fresh()).toEqual([words(subject)]);
          h.report('finished');
          h.gate.unfinishedPrompt();
          expect(h.current()).toMatchObject({ utteranceId: null, interruptions: lost });
        }
        h.scheduler.advanceBy(waitMs);
        const told = waitMs === REPLAY_HOLD_LIMIT_MS;
        expect(h.fresh()).toEqual(told ? [sessionPrompts.readbackStopped(subject)] : []);
        expect(h.reply('yes')).toBe('not-armed');
        expectAskedAgain(h, told ? 'not counted' : 'too early');
      }
    },
  );

  it.each(SUBJECTS)(
    '[T06] %s: sends nothing when something else was said, while earlier words are open, once the target has changed, and once the time is up',
    (subject) => {
      const other = prompted(subject, 0);
      other.sayOther();
      other.scheduler.advanceBy(GUARD_MS);
      expect(other.reply('yes')).toBe('not-last-said');
      expectAskedAgain(other, 'not counted');

      const held = prompted(subject, 0);
      held.scheduler.advanceBy(GUARD_MS);
      held.gate.heard(held.turn());
      expect(held.reply('yes')).toBe('held');
      expectAskedAgain(held, 'not counted');

      const changed = prompted(subject, 0);
      changed.scheduler.advanceBy(GUARD_MS);
      changed.version = CHANGED;
      expect(changed.reply('yes')).toBe('stale');
      expect(changed.over).toEqual(['targetChanged']);
      changed.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      expect(changed.fresh()).toEqual([]);

      // Read again until the time is nearly up, so that it runs out before the next reading.
      const late = gateHarness(subject);
      late.begin();
      late.fresh();
      late.scheduler.advanceBy(LIFE_MS - 1_000);
      late.report('finished');
      late.gate.unfinishedPrompt();
      late.scheduler.advanceBy(1_000);
      expect(late.reply('yes')).toBe('not-pending');
      expect(late.over).toEqual(['expired']);
      expect(late.fresh()).toEqual([]);
    },
  );

  it.each(SUBJECTS)(
    '[T06] %s: the finish that goes as the target is read sends nothing, and the caller hears that',
    (subject) => {
      const h = prompted(subject, 0);
      const lost = h.said.at(-1)?.id as UtteranceId;
      h.scheduler.advanceBy(GUARD_MS);
      h.onTargetRead = () => {
        h.know('unknown', lost);
      };
      expect(h.reply('yes')).toBe('uncertain');
      expect(h.over).toEqual([]);
      expect(h.fresh()).toEqual([sessionPrompts.consentUncertain(subject), words(subject)]);
    },
  );
});

describe('[T06] everything else in that guard window', () => {
  it.each<{ name: string; cut: (h: GateHarness) => void }>([
    { name: 'an interruption with no signal', cut: (h) => h.gate.interrupted() },
    { name: 'one with the caller speaking', cut: (h) => h.gate.interrupted('speaking') },
    { name: 'one with the words complete', cut: (h) => h.gate.interrupted('utteranceEnded') },
    {
      name: 'one with a signal nobody knows',
      cut: (h) => h.gate.interrupted('unfinished' as InterruptionSignal),
    },
  ])(
    '[T06] $name loses the reading, whoever reports it, and a yes is not about it, also after an unfinished prompt',
    (form) => {
      for (const ms of PLACES) {
        for (const prompts of [0, 1]) {
          const h = inGuardWindow('draft', ms);
          const before = h.current();
          for (let count = 0; count < prompts; count += 1) h.gate.unfinishedPrompt();
          form.cut(h);
          expectLost(h, before);
          expect(h.reply('yes')).toBe('not-armed');
          expect(h.over).toEqual([]);
        }
      }
    },
  );

  it('[T06] the tracker’s news that the reading was cut off loses it, also after an unfinished prompt', () => {
    const h = inGuardWindow('draft', 100);
    const before = h.current();
    const reading = h.reading();
    h.gate.unfinishedPrompt();
    h.report('interrupted', reading);
    expectLost(h, before);
  });

  it('[T06] every key does what it does after an interruption there, at once and later', () => {
    for (const key of DTMF_KEYS) {
      for (const afterMs of [0, GUARD_MS - 100, GUARD_MS, REPLAY_HOLD_LIMIT_MS - 1]) {
        const [after, without] = [true, false].map((prompted) => {
          const h = inGuardWindow('draft', 100);
          if (prompted) h.gate.unfinishedPrompt();
          else h.gate.interrupted('speaking');
          h.scheduler.advanceBy(afterMs);
          const result = h.gate.key(key);
          const pending = h.gate.pending();
          h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
          return { result, pending, over: h.over, said: h.fresh() };
        });
        expect(after, key).toEqual(without);
        if (key === '1' || key === '5') expect(after?.result, key).toBe('discarded');
        if (key === '1') expect(after?.over).toEqual([]);
      }
    }
  });
});

describe('[T06] the gate beside one that takes every unfinished prompt for an interruption, remembers nothing of it, and knows no end of the question', () => {
  const REPORTS: readonly Answering[] = [
    'finished',
    'finished',
    'finished',
    'unknown',
    'interrupted',
    'not-finished',
    'throws',
  ];
  const STARTS: readonly SpeechStart[] = ['after', 'early', 'unknown'];

  /** Even numbers from 0 up to 1 for a seed, the same on every run. */
  function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
  }

  /** What can be seen of a gate from outside, but for the lines with these places in what was said. */
  const seen = (h: GateHarness, but: ReadonlySet<number> = new Set()): unknown => ({
    pending: h.gate.pending(),
    over: [...h.over],
    said: h.said.map(({ id, text }, place) => `${id} ${but.has(place) ? 'its line' : text}`),
    errors: h.errors.length,
  });

  it('[T06] in long random runs both do the same for a no, a 1, a 2, every other key, words, interruptions, unfinished prompts and silences; a yes alone gets something else, and only after an unfinished prompt in the guard window of a question that was heard', () => {
    const results = new Map<string, number>();
    const forYes = new Map<string, number>();
    let remembered = 0;
    let lost = 0;
    let armedMeanwhile = 0;
    for (let seed = 1; seed <= 3_000; seed += 1) {
      const random = seeded(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
      const subject = pick(SUBJECTS);
      const now = gateHarness(subject, {
        words: () => `${QUESTION[subject]} Say yes or no.`,
        playedUpTo: () => pick([0, 1_000_000, 1_001_000]),
      });
      const before = gateHarness(subject, { words: () => `${QUESTION[subject]} Say yes or no.` });
      const both = [now, before] as const;
      /** The same is done to both, and what comes of it is the same. */
      const same = <T>(what: string, act: (h: GateHarness) => T): void => {
        const [here, there] = both.map(act);
        expect(here, `seed ${String(seed)}: ${what}`).toEqual(there);
        const name = `${what} ${String(here)}`;
        results.set(name, (results.get(name) ?? 0) + 1);
      };

      /** What the tracker answers for each reading now. */
      const answers = new Map<string, Answering>();
      /** When the guard window of each reading reported finished ends, while nothing has ended it. */
      const windows = new Map<string, number>();
      const startGuard = (id: string): void => {
        if (!windows.has(id)) windows.set(id, before.scheduler.now() + GUARD_MS);
      };
      /** The reading that a yes can still be about, as it has to be, and when its window ends. */
      let heard = null as { readonly id: UtteranceId; readonly endsAt: number } | null;
      /** Whether words came that were never worked out, on this confirmation. */
      let open = false;
      /** The lines that differ, each the one right after a yes. */
      const itsLine = new Set<number>();
      same('begin', (h) => h.begin().state);
      for (let step = 0; step < 60; step += 1) {
        // While a yes can be about a reading that was lost, time passes and a yes comes more often.
        const more = heard === null ? 1 : random();
        const roll: number = more < 0.35 ? 0.5 : more < 0.55 ? 0.8 : random();
        const pending = before.gate.pending();
        const reading = pending?.utteranceId ?? null;
        const sent = before.said.some(({ id }) => id === reading);
        const time = before.scheduler.now();
        if (pending === null) {
          both.forEach((h) => (h.version = VERSION));
          open = false;
          same('begin', (h) => h.begin().state);
        } else if (roll < 0.12) {
          same('send', (h) => h.fresh().length);
        } else if (roll < 0.2) {
          if (reading === null || pending.state !== 'reading') continue;
          answers.set(reading, 'finished');
          same('heard to the end', (h) => {
            h.fresh();
            h.report('finished', reading);
          });
          startGuard(reading);
          const ms = pick([0, 100, GUARD_MS]);
          same('the guard window', (h) => {
            h.scheduler.advanceBy(ms);
          });
        } else if (roll < 0.42) {
          const about: UtteranceId | null = reading ?? heard?.id ?? null;
          if (about === null || (reading !== null && !sent)) continue;
          // What a yes can be about mostly stays as it is.
          const answer = reading === null && random() < 0.7 ? 'finished' : pick(REPORTS);
          const tell = random() < 0.8;
          answers.set(about, answer);
          if (tell && answer === 'finished') startGuard(about);
          else if (tell) windows.delete(about);
          if (tell && answer !== 'finished' && about === heard?.id) heard = null;
          same('report', (h) => {
            if (tell) h.report(answer, about);
            else h.know(answer, about);
          });
        } else if (roll < 0.57) {
          const ms =
            heard === null
              ? pick([0, 1, 100, 200, GUARD_MS, QUIET_MS, 5_000])
              : pick([100, GUARD_MS, GUARD_MS, QUIET_MS, 5_000]);
          same('time', (h) => {
            h.scheduler.advanceBy(ms);
          });
          // A window that ran out with the finish in doubt has armed nothing, and is over.
          for (const [id, endsAt] of [...windows]) {
            const over = before.scheduler.now() >= endsAt;
            if (over && answers.get(id) !== 'finished') windows.delete(id);
          }
        } else if (roll < 0.69) {
          const endsAt = reading === null ? undefined : windows.get(reading);
          const inTime = pending.state === 'reading' && reading !== null && endsAt !== undefined;
          now.gate.unfinishedPrompt();
          before.gate.interrupted('speaking');
          if (pending.state === 'armed') armedMeanwhile += 1;
          else if (reading !== null) lost += 1;
          if (inTime && answers.get(reading) === 'finished') {
            const stopped = pending.interruptions + 1 >= MAX_INTERRUPTED_READBACKS;
            heard = stopped ? null : { id: reading, endsAt };
            if (!stopped) remembered += 1;
          }
        } else if (roll < 0.76) {
          const key = pick([...DTMF_KEYS, '1', '1', '1', '2'] as const);
          if (key === '1' || key === '7') heard = null;
          same(`key ${key} while ${pending.state}`, (h) => h.gate.key(key));
          // A key asks the tracker itself, and so finds a finish that the gate was not told of.
          const found =
            pending.state === 'reading' && before.gate.pending()?.utteranceId === reading;
          if (found && reading !== null && key !== '*' && answers.get(reading) === 'finished') {
            startGuard(reading);
          }
        } else if (roll < 0.79) {
          same(`no while ${pending.state}`, (h) => h.reply('no'));
        } else if (roll < 0.83) {
          const start = pick(STARTS);
          const yes = (h: GateHarness): GateAnswerResult => h.reply('yes', { began: () => start });
          const stands =
            heard !== null && time >= heard.endsAt && answers.get(heard.id) === 'finished';
          if (heard === null || !stands) {
            same(`yes, ${start}, while ${pending.state}`, yes);
          } else {
            // The one difference. The other gate has forgotten the reading.
            const where = `seed ${String(seed)}, step ${String(step)}`;
            const last = now.questionLast(heard.id);
            const changed = now.version !== VERSION;
            const [here, there] = both.map(yes);
            expect(there, where).toBe('not-armed');
            forYes.set(String(here), (forYes.get(String(here)) ?? 0) + 1);
            if (here === 'held') expect(open, where).toBe(true);
            else if (start !== 'after') {
              expect(here, where).toBe(start === 'early' ? 'began-early' : 'start-unknown');
            } else if (!last) expect(here, where).toBe('not-last-said');
            else expect(here, where).toBe(changed ? 'stale' : 'consented');
            heard = null;
            if (here === 'consented' || here === 'stale') {
              const over = here === 'stale' ? 'targetChanged' : 'consented';
              expect(now.over.at(-1), where).toBe(over);
              expect(now.over.length, where).toBe(before.over.length + 1);
              now.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
              expect(now.gate.pending(), where).toBeNull();
              expect(now.gate.key('1'), where).toBe('not-pending');
              // From here on the two calls are not the same.
              break;
            }
            // It did not count: they are the same again, but for the line that says so.
            same('send', (h) => h.fresh().length);
            const place = now.said.length - 2;
            const early = here === 'began-early' || here === 'start-unknown';
            expect(now.said[place]?.text, where).toBe(
              early
                ? sessionPrompts.answerTooEarly(subject)
                : sessionPrompts.answerNotCounted(subject),
            );
            expect(before.said[place]?.text).toBe(sessionPrompts.answerTooEarly(subject));
            itsLine.add(place);
          }
        } else if (roll < 0.86) {
          const signal = roll < 0.84 ? 'speaking' : 'utteranceEnded';
          if (heard !== null && (signal === 'speaking' || time < heard.endsAt)) heard = null;
          same('interruption', (h) => {
            h.gate.interrupted(signal);
          });
        } else if (roll < 0.91) {
          const reason = pick([undefined, undefined, ...READ_AGAIN_REASONS]);
          const back = random() < 0.3;
          const worked = random() < 0.7;
          if (heard !== null && time < heard.endsAt) heard = null;
          if (worked && reason === 'repeat') heard = null;
          open ||= !worked;
          same('words', (h) => {
            const turn = h.turn();
            h.gate.interrupted('utteranceEnded');
            h.gate.heard(turn);
            if (back) h.gate.askedBack(turn);
            if (worked) h.gate.understood(turn, reason);
          });
        } else if (roll < 0.93) {
          same('something else said', (h) => {
            h.sayOther();
          });
        } else if (roll < 0.97) {
          const at = time - pick([0, 1_000]);
          const wordless = random() < 0.5;
          same('silence', (h) => {
            h.silent({ callerAt: at, wordless });
          });
        } else if (roll < 0.98) {
          same('the target changes', (h) => {
            h.version = CHANGED;
          });
        } else {
          const about = reading ?? heard?.id ?? null;
          if (heard !== null && about === heard.id && time < heard.endsAt) heard = null;
          if (about !== null)
            same('refused', (h) => {
              h.gate.refused(about);
            });
        }
        // A reading that was queued since is the one that every answer is about.
        if ((before.gate.pending()?.utteranceId ?? null) !== null) heard = null;
        if (before.gate.pending() === null) heard = null;
        expect(seen(now, itsLine), `seed ${String(seed)}, step ${String(step)}`).toEqual(
          seen(before, itsLine),
        );
      }
    }
    expect(remembered, 'the runs get to such prompts').toBeGreaterThan(300);
    expect(lost, 'and to many that cost a reading').toBeGreaterThan(600);
    expect(armedMeanwhile, 'or come once the gate is armed').toBeGreaterThan(50);
    for (const [name, least] of [
      ['consented', 20],
      ['began-early', 20],
      ['start-unknown', 20],
      ['not-last-said', 3],
      ['held', 1],
    ] as const) {
      expect(forYes.get(name) ?? 0, `a yes about a lost reading: ${name}`).toBeGreaterThan(least);
    }
    for (const [name, least] of [
      ['key 1 while armed consented', 50],
      ['key 1 while armed held', 5],
      ['key 1 while reading discarded', 50],
      ['key 2 while armed cancelled', 20],
      ['key 2 while reading cancelled', 20],
      ['no while armed cancelled', 20],
      ['no while reading cancelled', 20],
      ['yes, after, while armed consented', 20],
    ] as const) {
      expect(results.get(name) ?? 0, name).toBeGreaterThan(least);
    }
  });

  it('[T06] once the readings have stopped, an unfinished prompt only waits, as any interruption does', () => {
    const [now, before] = [0, 1].map(() => {
      const h = gateHarness();
      h.begin();
      for (let cut = 0; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
        h.fresh();
        h.gate.interrupted('utteranceEnded');
        h.scheduler.advanceBy(QUIET_MS);
      }
      h.fresh();
      return h;
    }) as [GateHarness, GateHarness];
    now.gate.unfinishedPrompt();
    before.gate.interrupted('speaking');
    for (let waited = 0; waited < 20; waited += 1) {
      expect(seen(now)).toEqual(seen(before));
      for (const h of [now, before]) {
        h.scheduler.advanceBy(500);
        h.fresh();
      }
    }
  });
});
