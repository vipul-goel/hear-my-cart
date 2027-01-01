import { describe, expect, it } from 'vitest';

import { turnPrompt } from '../../../../../tests/support/mock-relay-caller/frames.js';
import {
  SPEECH_PRIORITIES,
  createScriptedPlaybackTracker,
} from '../../../src/voice/session/index.js';
import {
  KNOWN_START_LEAD_MS,
  WINDOW_AT_LEAST_MS,
  WORDS_HANDED_OVER_MS,
} from '../../../src/voice/session/call/certainly-after.js';
import {
  GUARD_MS,
  HOLD_WAIT_MS,
  NOT_COUNTED_LINES,
  QUESTION,
  QUIET_MS,
  UNCERTAIN_LINE,
  arm,
  buildWith,
  callSpeaks,
  callerSpeaks,
  cutOff,
  draftRequest,
  interruptCall,
  pauseOnStar,
  pendingOf,
  piecePlayed,
  playOut,
  press,
  receive,
  scriptedHarness,
  settle,
  wordsFrame,
} from './consent-harness.js';
import {
  FIRST_START_MS,
  HANDED_OVER_MS,
  KINDS,
  KNOWN_LEAD_MS,
  READBACKS,
  SIGN_FRAMES,
  SPOKEN_MS,
  YES_COUNTS_MS,
  armNow,
  armed,
  arriveTogether,
  askOnEvents,
  askScripted,
  askUnknown,
  expectAskedAgain,
  expectConfirmedOnce,
  expectStillAsked,
  resultsOf,
  say,
  sayInTime,
  speaksUpToWords,
  type Armed,
  type Said,
  type SignName,
} from './spoken-consent-support.js';

/*
 * A spoken yes or no to a question that was read back (docs/FEATURES.md, sections 6.5 and 6.8;
 * docs/TEST_PLAN.md, T06). A yes counts only when the call can take it that the caller began it after
 * the question had finished playing and the guard window had passed, when nothing else was said since
 * the question, and when nothing the caller said before is still being worked out. Any other yes
 * sends and withdraws nothing, is kept for nothing, and gets the question again. A no ends the
 * question in every state.
 *
 * The time at which its words come decides: 2,520 ms and 600 ms for each word after that moment, or
 * later. No report of a beginning is needed. Against a yes are a first sign of it that came too early,
 * and other words that came less than 2,520 ms before it. A final prompt with no word in it shows
 * nothing. The rule rests on an assumption: that from the beginning of an utterance to its words the
 * platform needs no longer than that time. The readbacks here end with their question, so that the
 * question and the whole message have one end.
 */

interface Case extends Said {
  readonly title: string;
}

const speaking = (at: number) => ({ sign: 'speaking', at }) as const;
const started = (at: number) => ({ sign: 'turnStart', at }) as const;
/** Long after the question, and still too soon for a word with no sign of when it was begun. */
const LATE_MS = 2_600;
/** Nearly as late as an answer can come: a question waits for 45 seconds. */
const LAST_MS = 44_000;
/** So long after the gate armed, a yes of three words counts at the earliest. */
const THREE_WORDS_COUNT_MS = 4_320;

const EARLY: readonly Case[] = [
  {
    title: 'one millisecond before a beginning can count',
    signs: [speaking(FIRST_START_MS - 1)],
    wordsAt: FIRST_START_MS - 1 + SPOKEN_MS,
  },
  {
    title: 'at the instant the gate armed',
    signs: [speaking(0)],
    wordsAt: SPOKEN_MS,
  },
  {
    title: 'at the instant the gate armed, with the words long after',
    signs: [speaking(0)],
    wordsAt: LATE_MS + 1_000,
  },
  {
    title: 'one millisecond before a beginning can count, by a turn that starts',
    signs: [started(FIRST_START_MS - 1)],
    wordsAt: FIRST_START_MS - 1 + SPOKEN_MS,
  },
  {
    title: 'at the instant the gate armed, by a turn that starts, with the words long after',
    signs: [started(0)],
    wordsAt: LATE_MS + 1_000,
  },
  {
    title: 'too early by a turn that goes on, with a start of it in time',
    signs: [{ sign: 'turnInterim', at: FIRST_START_MS - 1 }, started(FIRST_START_MS + 200)],
    wordsAt: FIRST_START_MS + 200 + SPOKEN_MS,
  },
  {
    title: 'too early, with a second report in time',
    signs: [speaking(FIRST_START_MS - 1), speaking(FIRST_START_MS + 200)],
    wordsAt: FIRST_START_MS + 200 + SPOKEN_MS,
  },
  {
    title: 'too early by a partial prompt, with a report in time',
    signs: [
      { sign: 'partial', at: FIRST_START_MS - 1 },
      { sign: 'speaking', at: FIRST_START_MS + 200 },
    ],
    wordsAt: FIRST_START_MS + 200 + SPOKEN_MS,
  },
];

/** Signs that somebody speaks and not since when. */
const NO_START: readonly SignName[] = [
  'stopped',
  'unreadable',
  'partial',
  'interrupt',
  'turnInterim',
  'turnEnd',
  'turnUnknown',
];

const NO_SIGN: readonly (readonly [title: string, wordsAt: number, counts: boolean])[] = [
  ['no sign at all', FIRST_START_MS + SPOKEN_MS, false],
  ['no sign, 2,599 ms after the gate armed', LATE_MS - 1, false],
  ['no sign, 2,600 ms after the gate armed', LATE_MS, false],
  ['no sign, 3,119 ms after the gate armed', YES_COUNTS_MS - 1, false],
  ['no sign, 3,120 ms after the gate armed', YES_COUNTS_MS, true],
  ['no sign, 44 seconds after the gate armed', LAST_MS, true],
];

/** Nothing here shows when the yes was begun, and nothing that it was begun too early. */
const UNKNOWN: readonly Case[] = [
  { title: 'the report together with the words', signs: [speaking(1_000)], wordsAt: 1_000 },
  {
    title: 'the report together with the words, 44 seconds after the gate armed',
    signs: [speaking(LAST_MS)],
    wordsAt: LAST_MS,
  },
  {
    title: 'the report just too close to the words',
    signs: [speaking(1_000)],
    wordsAt: 1_000 + KNOWN_LEAD_MS - 1,
  },
  {
    title: 'the start of the turn together with the words',
    signs: [started(1_000)],
    wordsAt: 1_000,
  },
  {
    title: 'the start of the turn just too close to the words',
    signs: [started(1_000)],
    wordsAt: 1_000 + KNOWN_LEAD_MS - 1,
  },
  ...NO_START.flatMap((sign): Case[] => [
    {
      title: `${sign} first, the start of the turn after it, and the words long after`,
      signs: [{ sign, at: 1_000 }, started(1_001)],
      wordsAt: LAST_MS,
    },
    {
      title: `${sign} first, the report after it, and the words long after`,
      signs: [{ sign, at: 1_000 }, speaking(1_001)],
      wordsAt: LAST_MS,
    },
    { title: `${sign} alone`, signs: [{ sign, at: 1_000 }], wordsAt: 1_000 + SPOKEN_MS },
    {
      title: `${sign} alone, and the words long after`,
      signs: [{ sign, at: 1_000 }],
      wordsAt: LAST_MS,
    },
  ]),
  {
    title: 'only the report that the caller stopped speaking',
    signs: [{ sign: 'stopped', at: 1_000 }],
    wordsAt: 1_000 + SPOKEN_MS,
  },
  {
    title: 'only a report with a value nobody knows',
    signs: [{ sign: 'unreadable', at: 1_000 }],
    wordsAt: 1_000 + SPOKEN_MS,
  },
  {
    title: 'only a partial prompt',
    signs: [{ sign: 'partial', at: 1_000 }],
    wordsAt: 1_000 + SPOKEN_MS,
  },
  {
    title: 'only an interruption',
    signs: [{ sign: 'interrupt', at: 1_000 }],
    wordsAt: 1_000 + SPOKEN_MS,
  },
  {
    title: 'a partial prompt first and a report after it',
    signs: [{ sign: 'partial', at: 1_000 }, speaking(1_001)],
    wordsAt: 1_001 + SPOKEN_MS,
  },
];

/**
 * The same case with its words at another time. What came long before the words stays where it was,
 * and what came together with them or just before them moves with them.
 */
function withWordsAt(c: Case, wordsAt: number): Case {
  const moved = Math.max(0, wordsAt - c.wordsAt);
  const signs = (c.signs ?? []).map(({ sign, at }) => ({
    sign,
    at: Math.min(at + moved, wordsAt),
  }));
  return { ...c, signs, wordsAt };
}

/**
 * The beginning was reported in time, and the words came sooner than a caller who began it then can
 * have said them and the platform handed them over: 2,520 ms and 600 ms for each word.
 */
const TOO_SOON: readonly Case[] = (
  [
    ['the report', speaking],
    ['the start of the turn', started],
  ] as const
).flatMap(([what, sign]): Case[] => [
  {
    title: `${what} at the first instant that counts, and the words 50 ms after it`,
    signs: [sign(FIRST_START_MS)],
    wordsAt: FIRST_START_MS + KNOWN_LEAD_MS,
  },
  {
    title: `${what} at the first instant that counts, and the words 3,119 ms after the gate armed`,
    signs: [sign(FIRST_START_MS)],
    wordsAt: YES_COUNTS_MS - 1,
  },
  {
    title: `${what} two seconds after the question, and the words soon after it`,
    signs: [sign(2_000)],
    wordsAt: 2_000 + SPOKEN_MS,
  },
  {
    title: `${what} 400 ms after the gate armed for a yes begun before it, and the words soon after`,
    signs: [sign(400)],
    wordsAt: 900,
  },
  {
    title: `${what} in time, and three words one millisecond too soon for three`,
    text: 'Yes, go ahead.',
    signs: [sign(1_000)],
    wordsAt: THREE_WORDS_COUNT_MS - 1,
  },
]);

const IN_TIME: readonly Case[] = [
  {
    title: 'at the first instant that counts',
    signs: [speaking(FIRST_START_MS)],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: 'at the first instant that counts, by a turn that starts',
    signs: [started(FIRST_START_MS)],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: 'as close to the words as a report may come',
    signs: [speaking(YES_COUNTS_MS - KNOWN_LEAD_MS)],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: 'as close to the words as a report may come, by a turn that starts',
    signs: [started(YES_COUNTS_MS - KNOWN_LEAD_MS)],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: 'in time by a turn that starts, goes on and ends',
    signs: [
      started(YES_COUNTS_MS - SPOKEN_MS),
      { sign: 'turnInterim', at: YES_COUNTS_MS - 300 },
      { sign: 'turnEnd', at: YES_COUNTS_MS },
    ],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: 'in time by both reports, the start of the turn first',
    signs: [started(YES_COUNTS_MS - SPOKEN_MS), speaking(YES_COUNTS_MS - SPOKEN_MS + 1)],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: 'in time by both reports, the start of the turn last and close to the words',
    signs: [speaking(YES_COUNTS_MS - SPOKEN_MS), started(YES_COUNTS_MS - 1)],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: 'one millisecond after the first instant that counts',
    signs: [speaking(FIRST_START_MS + 1)],
    wordsAt: YES_COUNTS_MS + 1,
  },
  {
    title: 'four seconds after the question',
    signs: [speaking(4_000)],
    wordsAt: 4_000 + SPOKEN_MS,
  },
  {
    title: 'in time, with three words that come when three count',
    text: 'Yes, go ahead.',
    signs: [speaking(1_000)],
    wordsAt: THREE_WORDS_COUNT_MS,
  },
  {
    title: 'in time by a turn that starts, with three words that come when three count',
    text: 'Yes, go ahead.',
    signs: [started(1_000)],
    wordsAt: THREE_WORDS_COUNT_MS,
  },
];

const titled = (cases: readonly Case[]) => cases.map((row) => [row.title, row] as const);

/** The guard window of these calls is not longer than the rule's own shortest window. */
it('[T06] the edges below are those of the rule’s own window, counted from the armed gate', () => {
  expect(WINDOW_AT_LEAST_MS).toBe(300);
  expect(FIRST_START_MS).toBe(300);
  expect(KNOWN_START_LEAD_MS).toBe(50);
  expect(WORDS_HANDED_OVER_MS).toBe(2_520);
  expect(GUARD_MS).toBeLessThanOrEqual(300);
});

describe.each(KINDS)('[T06] a spoken yes to a %s: when the caller began it', (kind) => {
  it.each(titled(EARLY))(
    '[T06] begun %s: nothing happens and the question comes again',
    (_t, c) => {
      const call = armed(kind);
      const from = call.h.port.messages.length;
      say(call, c);
      expectAskedAgain(call, 'began-early', from);
    },
  );

  /** The case on a call of its own: nothing happens, and the question comes again. */
  function expectTooSoon(c: Case): void {
    const call = armed(kind);
    const from = call.h.port.messages.length;
    say(call, c);
    expectAskedAgain(call, 'start-unknown', from);
  }

  /** The case on a call of its own: confirmed exactly once, and by nobody but the gate. */
  function expectCounts(c: Case): void {
    const call = armed(kind);
    const from = call.h.port.messages.length;
    say(call, c);
    expect(resultsOf(call)).toEqual(['consented']);
    expectConfirmedOnce(call);
    expect(call.h.flow.gateAnswers[0]?.pending, 'nothing is pending then').toBeNull();
    expect(call.h.flow.speeches, 'the words are worked out by nobody').toEqual([]);
    expect(call.h.port.texts(from), 'the gate says nothing itself').toEqual([]);
  }

  it.each(NO_SIGN.filter(([, , counts]) => !counts))(
    '[T06] a beginning that is not known (%s): nothing happens and the question comes again',
    (title, wordsAt) => {
      expectTooSoon({ title, wordsAt });
    },
  );

  it.each(NO_SIGN.filter(([, , counts]) => counts))(
    '[T06] a beginning that is not known (%s), and words that come when they count: confirmed exactly once',
    (title, wordsAt) => {
      expectCounts({ title, wordsAt });
    },
  );

  it.each(titled(UNKNOWN))(
    '[T06] a beginning that is not known (%s), and words sooner than 3,120 ms after the gate armed: nothing happens and the question comes again',
    (_t, c) => {
      if (c.wordsAt < YES_COUNTS_MS) expectTooSoon(c);
      expectTooSoon(withWordsAt(c, YES_COUNTS_MS - 1));
    },
  );

  it.each(titled(UNKNOWN))(
    '[T06] a beginning that is not known (%s), and words from 3,120 ms after the gate armed on: confirmed exactly once',
    (_t, c) => {
      expectCounts(withWordsAt(c, YES_COUNTS_MS));
      expectCounts(withWordsAt(c, LAST_MS));
    },
  );

  it.each(titled(TOO_SOON))(
    '[T06] a beginning that is reported in time (%s): nothing happens and the question comes again',
    (_t, c) => {
      expectTooSoon(c);
    },
  );

  it.each(titled(IN_TIME))('[T06] begun %s: confirmed exactly once', (_t, c) => {
    expectCounts(c);
  });

  it('[T06] a yes whose beginning is reported while the question still plays and whose words come 4.6 s after the gate armed: it does not count, and the question comes again', () => {
    const asked = askScripted(kind);
    receive(asked.h, callerSpeaks('on'));
    asked.h.scheduler.advanceBy(200);
    const call = armNow(asked);
    const from = call.h.port.messages.length;
    say(call, { wordsAt: LATE_MS + 2_000 });
    expectAskedAgain(call, 'began-early', from);
  });

  it.each([true, false])(
    '[T06] a yes whose turn is reported to start while the question still plays (heard as its first sign: %s) and whose words come 4.6 s after the new reading: it does not count, and the question comes again',
    (first) => {
      const asked = askScripted(kind);
      if (!first) receive(asked.h, SIGN_FRAMES.partial);
      receive(asked.h, SIGN_FRAMES.turnStart);
      // Any prompt cuts the reading off. It is read again, and heard to its end.
      asked.h.scheduler.advanceBy(HOLD_WAIT_MS);
      const call = armNow(asked);
      const from = call.h.port.messages.length;
      say(call, { wordsAt: LATE_MS + 2_000 });
      settle(call.h);
      expect(resultsOf(call)).toEqual(['began-early']);
      expectStillAsked(call);
      expect(call.h.port.texts(from).at(-1)).toBe(READBACKS[kind]);
    },
  );

  it('[T06] a start on the final prompt itself shows nothing, and neither does its end: the time of the words decides', () => {
    for (const turnState of ['start', 'interim', 'end', 'started']) {
      for (const at of [LATE_MS, YES_COUNTS_MS - 1]) {
        const call = armed(kind);
        call.h.scheduler.advanceBy(at);
        const from = call.h.port.messages.length;
        receive(call.h, turnPrompt('Yes.', { last: true, turnState }));
        expectAskedAgain(call, 'start-unknown', from);
      }
      const inTime = armed(kind);
      inTime.h.scheduler.advanceBy(YES_COUNTS_MS);
      receive(inTime.h, turnPrompt('Yes.', { last: true, turnState }));
      expectConfirmedOnce(inTime);
    }
  });

  it.each(['speaking', 'turnStart'] as const)(
    '[T06] a beginning reported by %s 2,519 ms after other words can be theirs, so the yes does nothing, and one 2,520 ms after them is no reason against it',
    (sign) => {
      for (const [afterMs, result] of [
        [HANDED_OVER_MS - 1, 'start-unknown'],
        [HANDED_OVER_MS, 'consented'],
      ] as const) {
        const call = withEarlierWords(700);
        const at = 700 + afterMs;
        // The words come late enough either way: after 3,120 ms.
        say(call, { signs: [{ sign, at }], wordsAt: at + SPOKEN_MS });
        expect(resultsOf(call)).toEqual([result]);
        if (result === 'consented') expectConfirmedOnce(call);
        else expectStillAsked(call);
      }
    },
  );

  it.each(
    (['speaking', 'turnStart'] as const).flatMap((sign) =>
      [100, FIRST_START_MS - 1, FIRST_START_MS, 1_500].map((umAt) => [umAt, sign] as const),
    ),
  )(
    '[T06] "um" and a yes, both begun too early: the words of "um" come %i ms after the gate armed and take the report of the yes with them, and a second one by %s is no beginning',
    (umAt, sign) => {
      const call = armed(kind);
      call.h.flow.onSpeech = (_text, session) => {
        const latest = call.h.flow.speechTurns.at(-1);
        if (latest !== undefined) session.gate.understood(latest.turn);
      };
      say(call, { text: 'Um.', signs: [{ sign, at: 50 }], wordsAt: umAt });
      const at = Math.max(FIRST_START_MS, umAt);
      // The words of the yes come so late that only the words of "um" keep the report from counting.
      say(call, { signs: [{ sign, at }], wordsAt: YES_COUNTS_MS + 100 });
      expect(resultsOf(call)).toEqual(['start-unknown']);
      expectStillAsked(call);
    },
  );

  /** Words that were understood with nothing said to them, `wordsAt` after the gate armed. */
  function withEarlierWords(wordsAt: number): Armed {
    const call = armed(kind);
    call.h.flow.onSpeech = (_text, session) => {
      const latest = call.h.flow.speechTurns.at(-1);
      if (latest !== undefined) session.gate.understood(latest.turn);
    };
    say(call, { text: QUESTION, wordsAt });
    expect(call.h.flow.speeches).toEqual([QUESTION]);
    return call;
  }

  it('[T06] an earlier final prompt shows no later beginning, however late it comes: a yes with no sign right after it does nothing, and 2,520 ms after it counts', () => {
    for (const at of [HANDED_OVER_MS - 1, HANDED_OVER_MS, 10_000]) {
      for (const after of [0, HANDED_OVER_MS - 1]) {
        const soon = withEarlierWords(at);
        say(soon, { wordsAt: at + after });
        expect(resultsOf(soon), `${String(at)} and ${String(after)}`).toEqual(['start-unknown']);
        expectStillAsked(soon);
      }
      const late = withEarlierWords(at);
      say(late, { wordsAt: at + HANDED_OVER_MS });
      expect(resultsOf(late), String(at)).toEqual(['consented']);
      expectConfirmedOnce(late);
    }
  });

  it('[T06] an earlier final prompt soon after the gate armed: a yes with no sign does nothing until 2,520 ms after it, and counts from then on', () => {
    for (const [after, result] of [
      [HANDED_OVER_MS - 1, 'start-unknown'],
      [HANDED_OVER_MS, 'consented'],
      [LAST_MS - 1_000, 'consented'],
    ] as const) {
      const call = withEarlierWords(1_000);
      say(call, { wordsAt: 1_000 + after });
      expect(resultsOf(call), String(after)).toEqual([result]);
      if (result === 'consented') expectConfirmedOnce(call);
      else expectStillAsked(call);
    }
  });

  describe.each(['', '...'])('[T06] with "%s" as an earlier final prompt', (empty) => {
    /** A final prompt with no word in it, `at` after the gate armed, with nothing said to it. */
    function wordless(at: number, signs: Said['signs'] = []): Armed {
      const call = armed(kind);
      call.h.flow.onSpeech = (_text, session) => {
        const latest = call.h.flow.speechTurns.at(-1);
        if (latest !== undefined) session.gate.understood(latest.turn);
      };
      say(call, { text: empty, wordsAt: at, signs });
      expect(resultsOf(call), 'a prompt with no word is no yes').not.toContain('consented');
      expectStillAsked(call);
      return call;
    }

    it('[T06] it changes nothing for a yes with no sign after it: 3,119 ms after the gate armed the yes does nothing, and from 3,120 ms on it counts', () => {
      for (const at of [1_000, HANDED_OVER_MS, YES_COUNTS_MS - 1]) {
        const call = wordless(at);
        say(call, { wordsAt: YES_COUNTS_MS - 1 });
        expect(resultsOf(call).at(-1), String(at)).toBe('start-unknown');
        expectStillAsked(call);
      }
      for (const at of [HANDED_OVER_MS, 5_000]) {
        for (const later of [0, 50, 10_000]) {
          const call = wordless(at);
          say(call, { wordsAt: Math.max(YES_COUNTS_MS, at + later) });
          expect(resultsOf(call).at(-1), `${String(at)} and ${String(later)}`).toBe('consented');
          expectConfirmedOnce(call);
        }
      }
    });

    it.each(['speaking', 'turnStart'] as const)(
      '[T06] it takes no sign with it: a first sign by %s before the window ends, then this prompt, then a second report and a late yes, which does not count',
      (sign) => {
        for (const at of [1_000, HANDED_OVER_MS]) {
          const call = wordless(at, [{ sign, at: FIRST_START_MS - 1 }]);
          const secondAt = at + HANDED_OVER_MS;
          say(call, { signs: [{ sign, at: secondAt }], wordsAt: secondAt + SPOKEN_MS + 1_000 });
          expect(resultsOf(call).at(-1)).toBe('began-early');
          expectStillAsked(call);
        }
      },
    );

    it.each(['speaking', 'turnStart'] as const)(
      '[T06] a report by %s in time still counts for the yes when this prompt comes between them, or just before the report',
      (sign) => {
        const between = wordless(1_000, [{ sign, at: FIRST_START_MS }]);
        say(between, { wordsAt: YES_COUNTS_MS });
        expect(resultsOf(between).at(-1)).toBe('consented');
        expectConfirmedOnce(between);

        const before = wordless(1_000);
        say(before, { signs: [{ sign, at: 1_100 }], wordsAt: YES_COUNTS_MS });
        expect(resultsOf(before).at(-1)).toBe('consented');
        expectConfirmedOnce(before);
      },
    );
  });

  it('[T06] a yes with no sign, then a report of speech before the new reading is over, then the words of a second yes soon after it: neither yes counts, and the question comes again each time', () => {
    const call = armed(kind);
    say(call, { wordsAt: FIRST_START_MS + SPOKEN_MS });
    expect(resultsOf(call)).toEqual(['start-unknown']);
    // The caller begins again at once, before the question that follows has been heard.
    receive(call.h, callerSpeaks('on'));
    const again = armNow(call);
    const from = again.h.port.messages.length;
    say(again, { wordsAt: SPOKEN_MS });
    expectAskedAgain(again, 'began-early', from);
  });
});

describe.each(KINDS)('[T06] a spoken yes to a %s: before the gate is armed', (kind) => {
  it('[T06] while the question plays, at its end and at the last instant of the guard window', () => {
    const asked = askScripted(kind);
    const { h } = asked;
    let from = h.port.messages.length;
    receive(h, callerSpeaks('on'));
    h.scheduler.advanceBy(SPOKEN_MS);
    receive(h, wordsFrame('Yes.'));
    expectAskedAgain(asked, 'not-armed', from);

    from = h.port.messages.length;
    h.tracker.finish(pendingOf(h).utteranceId ?? undefined);
    receive(h, wordsFrame('Yes.'));
    expectAskedAgain(asked, 'not-armed', from);

    from = h.port.messages.length;
    h.tracker.finish(pendingOf(h).utteranceId ?? undefined);
    h.scheduler.advanceBy(GUARD_MS - 1);
    receive(h, wordsFrame('Yes.'));
    expectAskedAgain(asked, 'not-armed', from);

    // The guard window of the reading before does not arm the new one.
    h.scheduler.advanceBy(GUARD_MS * 2);
    expect(pendingOf(h).state).toBe('reading');
    expectStillAsked(asked);
  });

  it('[T06] while an interrupted reading waits to be read again, and once: nothing more is read later', () => {
    const asked = askScripted(kind);
    const { h } = asked;
    h.scheduler.advanceBy(100);
    interruptCall(h);
    const { interruptions } = pendingOf(h);
    const from = h.port.messages.length;
    receive(h, wordsFrame('Yes.'));
    expect(resultsOf(asked)).toEqual(['not-armed']);
    expectStillAsked(asked);
    expect(pendingOf(h).interruptions).toBe(interruptions);
    expect(h.port.texts(from)).toHaveLength(2);
    h.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
    expect(h.port.texts(from).filter((text) => text === READBACKS[kind])).toHaveLength(1);
  });

  it('[T06] after three interrupted readings a yes sends nothing and has the question read again', () => {
    const asked = askScripted(kind);
    const { h } = asked;
    for (let round = 0; round < 3; round += 1) {
      h.scheduler.advanceBy(100);
      interruptCall(h);
      h.scheduler.advanceBy(HOLD_WAIT_MS);
    }
    expect(pendingOf(h).utteranceId, 'the replays have stopped').toBeNull();
    const from = h.port.messages.length;
    receive(h, wordsFrame('Yes.'));
    // The caller was told that the call reads it no more by itself, so the time is not the reason.
    expect(resultsOf(asked)).toEqual(['not-armed']);
    expectStillAsked(asked);
    expect(h.port.texts(from)).toEqual([NOT_COUNTED_LINES[kind], READBACKS[kind]]);
    // That reading can be answered like any other.
    const again = armNow(asked);
    // The yes before is long over, so that the report of this one cannot be its own.
    sayInTime(again, 'Yes.', HANDED_OVER_MS);
    expectConfirmedOnce(again);
  });

  it('[T06] on a call that cannot tell whether the question finished, a yes never counts', () => {
    const asked = askUnknown(kind);
    const { h } = asked;
    const from = h.port.messages.length;
    h.scheduler.advanceBy(3_000);
    receive(h, callerSpeaks('on'));
    h.scheduler.advanceBy(SPOKEN_MS);
    receive(h, wordsFrame('Yes.'));
    expectAskedAgain(asked, 'uncertain', from, UNCERTAIN_LINE);
  });
});

describe.each(KINDS)('[T06] a spoken yes to a %s: what else must hold', (kind) => {
  it('[T06] nothing of a yes that did not count is kept: silence after the new reading confirms nothing, and one fresh yes confirms once', () => {
    const call = armed(kind);
    say(call, { wordsAt: 100 });
    const again = armNow(call);
    again.h.scheduler.advanceBy(3_000);
    expectStillAsked(again);
    sayInTime(again);
    expect(resultsOf(again)).toEqual(['start-unknown', 'consented']);
    expectConfirmedOnce(again);
  });

  it('[T06] nothing of a yes that did not count is kept: one fresh 1 after the new reading confirms once', () => {
    const call = armed(kind);
    say(call, { wordsAt: 100 });
    press(call.h, '1');
    expectStillAsked(call);
    const again = armNow(call);
    press(again.h, '1');
    expectConfirmedOnce(again);
  });

  it('[T06] a yes while the words before it are still being worked out: held, and the new reading ends the hold', () => {
    const call = armed(kind);
    sayInTime(call, QUESTION);
    expect(call.h.flow.speeches).toEqual([QUESTION]);
    const from = call.h.port.messages.length;
    sayInTime(call, 'Yes.', 200);
    expect(resultsOf(call).at(-1)).toBe('held');
    expectStillAsked(call);
    expect(call.h.port.texts(from)).toHaveLength(2);
    expect(call.h.port.texts(from).at(-1)).toBe(READBACKS[kind]);
    const again = armNow(call);
    press(again.h, '1');
    expect(again.h.flow.gateKeys.at(-1), 'no hold is left').toBe('consented');
    expectConfirmedOnce(again);
  });

  it('[T06] a yes after the words before it were worked out, with nothing said, confirms', () => {
    const call = armed(kind);
    call.h.flow.onSpeech = (_text, session) => {
      const latest = call.h.flow.speechTurns.at(-1);
      if (latest !== undefined) session.gate.understood(latest.turn);
    };
    sayInTime(call, QUESTION);
    sayInTime(call, 'Yes.', HANDED_OVER_MS);
    expectConfirmedOnce(call);
  });

  const OTHER = 'A made-up line about something else.';

  /** Every line that the call can say while the question waits. An alert is none, and comes below. */
  const OTHERS: readonly (readonly [what: string, say: (call: Armed) => void])[] = [
    ...SPEECH_PRIORITIES.filter((priority) => priority !== 'alert').map(
      (priority) =>
        [
          priority,
          (call: Armed) => call.h.session.speech.say({ priority, render: () => OTHER }),
        ] as const,
    ),
    ['a line beside the conversation', (call) => call.h.session.speech.sayAside?.(() => OTHER)],
  ];

  it.each(OTHERS)(
    '[T06] a yes after another line of the call (%s) answers that line, not the question; a 1 still confirms',
    (_what, sayOther) => {
      const spoken = armed(kind);
      sayOther(spoken);
      spoken.h.scheduler.advanceBy(QUIET_MS);
      expect(spoken.h.port.texts().at(-1)).toBe(OTHER);
      const from = spoken.h.port.messages.length;
      sayInTime(spoken);
      expectAskedAgain(spoken, 'not-last-said', from);

      const pressed = armed(kind);
      sayOther(pressed);
      pressed.h.scheduler.advanceBy(QUIET_MS);
      press(pressed.h, '1');
      expectConfirmedOnce(pressed);
    },
  );

  it('[T06] an alert is not said before the answer, so a yes counts, and a 1 as well; it comes once after that', () => {
    const answers: readonly ((call: Armed) => void)[] = [
      (call) => {
        sayInTime(call);
      },
      (call) => {
        press(call.h, '1');
      },
    ];
    for (const answer of answers) {
      const call = armed(kind);
      call.h.session.speech.say({ priority: 'alert', render: () => OTHER });
      call.h.scheduler.advanceBy(QUIET_MS);
      expect(call.h.port.count(OTHER), 'before the answer').toBe(0);
      answer(call);
      expectConfirmedOnce(call);
      call.h.scheduler.advanceBy(60_000);
      expect(call.h.port.count(OTHER), 'after it').toBe(1);
    }
  });

  it('[T06] a line that waits and was not said yet does not stand between the question and a yes', () => {
    const call = armed(kind);
    speaksUpToWords(call);
    // An alert is held while words come in. The first sign stays the report, so the start is known.
    receive(call.h, wordsFrame('ye', false));
    call.h.session.speech.say({ priority: 'alert', render: () => 'A made-up alert.' });
    settle(call.h);
    expect(call.h.port.count('A made-up alert.'), 'the alert still waits').toBe(0);
    receive(call.h, wordsFrame('Yes.'));
    expectConfirmedOnce(call);
  });

  it('[T06] a yes to a target that has changed meanwhile ends the question unconfirmed', () => {
    const call = armed(kind);
    call.target.version = (call.target.version ?? 0) + 1;
    const from = call.h.port.messages.length;
    sayInTime(call);
    expect(resultsOf(call)).toEqual(['stale']);
    expect(call.h.flow.consents).toEqual([]);
    expect(call.h.flow.reasons()).toEqual(['targetChanged']);
    expect(call.h.session.gate.pending()).toBeNull();
    expect(call.h.port.texts(from), 'the question is not read again').not.toContain(
      READBACKS[kind],
    );
  });

  it('[T06] the reasons are told in their order when more than one holds', () => {
    // Said before it could count, and after another line, to a target that has changed.
    const early = armed(kind);
    early.target.version = 99;
    early.h.session.speech.say({ priority: 'answer', render: () => 'A made-up line.' });
    settle(early.h);
    say(early, { signs: [speaking(1)], wordsAt: SPOKEN_MS });
    expect(resultsOf(early)).toEqual(['began-early']);

    const heldToo = armed(kind);
    sayInTime(heldToo, QUESTION);
    say(heldToo, { wordsAt: heldToo.h.scheduler.now() - heldToo.armedAt + 1 });
    expect(resultsOf(heldToo).at(-1)).toBe('held');

    const lastSaid = armed(kind);
    lastSaid.target.version = 99;
    lastSaid.h.session.speech.say({ priority: 'answer', render: () => 'A made-up line.' });
    settle(lastSaid.h);
    sayInTime(lastSaid);
    expect(resultsOf(lastSaid)).toEqual(['not-last-said']);
    for (const call of [early, heldToo, lastSaid]) expectStillAsked(call);
  });
});

/** What puts the end of a reading in doubt again, after the gate has armed. */
const DOUBTS = [
  ['a second closing event', callSpeaks('off')],
  ['a late report of a piece that was played', piecePlayed('Something else.')],
  ['an interrupt that names the question', cutOff('Made-up')],
] as const;

describe.each(KINDS)('[T06] a spoken yes to a %s, with the platform’s own events', (kind) => {
  function heard() {
    const asked = askOnEvents(kind);
    playOut(asked.h, READBACKS[kind]);
    asked.h.scheduler.advanceBy(GUARD_MS);
    expect(pendingOf(asked.h).state).toBe('armed');
    return { ...asked, armedAt: asked.h.scheduler.now() };
  }

  /** The caller speaks, as on live calls: the two events and then the words. */
  function speakUp({ h }: ReturnType<typeof heard>, text: string): void {
    h.scheduler.advanceBy(YES_COUNTS_MS - SPOKEN_MS);
    receive(h, callerSpeaks('on'));
    h.scheduler.advanceBy(SPOKEN_MS);
    receive(h, callerSpeaks('off'));
    h.scheduler.advanceBy(1);
    receive(h, wordsFrame(text));
  }

  it('[T06] after the question was played to its end, a yes confirms exactly once', () => {
    const call = heard();
    speakUp(call, 'Yes.');
    expect(resultsOf(call)).toEqual(['consented']);
    expectConfirmedOnce(call);
  });

  it.each(DOUBTS)(
    '[T06] %s takes the end of the question back before the yes: nothing is confirmed, and only a yes after the new reading counts',
    (_what, frame) => {
      const call = heard();
      receive(call.h, frame);
      expect(pendingOf(call.h).state).toBe('armed');
      const from = call.h.port.messages.length;
      speakUp(call, 'Yes.');
      expectAskedAgain(call, 'uncertain', from, UNCERTAIN_LINE);
      playOut(call.h, UNCERTAIN_LINE, READBACKS[kind]);
      call.h.scheduler.advanceBy(GUARD_MS);
      expect(pendingOf(call.h).state).toBe('armed');
      speakUp(call, 'Yes.');
      expectConfirmedOnce(call);
    },
  );

  it('[T06] a yes with nothing played yet, and one while the question plays, confirm nothing', () => {
    const asked = askOnEvents(kind);
    receive(asked.h, wordsFrame('Yes.'));
    expectStillAsked(asked);
    receive(asked.h, callSpeaks('on'), callerSpeaks('on'), wordsFrame('Yes.'));
    expectStillAsked(asked);
    expect(resultsOf(asked)).toHaveLength(2);
    expect(resultsOf(asked)).not.toContain('consented');
  });
});

describe.each(KINDS)('[T06] a spoken no to a %s', (kind) => {
  function expectEnded({ h, opened }: ReturnType<typeof askScripted>, from: number): void {
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings.map(({ confirmation }) => confirmation.id)).toEqual([opened.id]);
    expect(h.flow.reasons()).toEqual(['cancelled']);
    expect(h.flow.gateAnswers.at(-1)).toEqual({ result: 'cancelled', pending: null });
    expect(h.flow.speeches.filter((text) => /^no\b/i.test(text))).toEqual([]);
    expect(h.session.gate.pending()).toBeNull();
    // Nothing is read again, and a key or a yes after it confirms nothing.
    press(h, '1');
    receive(h, wordsFrame('Yes.'));
    h.scheduler.advanceBy(HOLD_WAIT_MS * 2);
    press(h, '1');
    expect(h.port.texts(from)).not.toContain(READBACKS[kind]);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toHaveLength(1);
  }

  const STATES: readonly (readonly [string, () => ReturnType<typeof askScripted>])[] = [
    ['while the question plays', () => askScripted(kind)],
    [
      'in the guard window',
      () => {
        const asked = askScripted(kind);
        asked.h.tracker.finish();
        asked.h.scheduler.advanceBy(GUARD_MS - 1);
        return asked;
      },
    ],
    ['at the instant the gate armed', () => armed(kind)],
    [
      'while an interrupted reading waits to be read again',
      () => {
        const asked = askScripted(kind);
        interruptCall(asked.h);
        return asked;
      },
    ],
    [
      'after three interrupted readings',
      () => {
        const asked = askScripted(kind);
        for (let round = 0; round < 3; round += 1) {
          interruptCall(asked.h);
          asked.h.scheduler.advanceBy(HOLD_WAIT_MS);
        }
        return asked;
      },
    ],
    [
      'while the words before it are still being worked out',
      () => {
        const call = armed(kind);
        sayInTime(call, QUESTION);
        return call;
      },
    ],
    [
      'after a yes that did not count',
      () => {
        const call = armed(kind);
        say(call, { wordsAt: 10 });
        return call;
      },
    ],
    [
      'when the target has changed',
      () => {
        const call = armed(kind);
        call.target.version = 99;
        return call;
      },
    ],
  ];

  it.each(STATES)('[T06] %s ends it unconfirmed, with no known beginning needed', (_t, open) => {
    const asked = open();
    const from = asked.h.port.messages.length;
    receive(asked.h, wordsFrame('No.'));
    expectEnded(asked, from);
  });

  it('[T06] on a call that cannot tell whether the question finished, a no ends it too', () => {
    const asked = askUnknown(kind);
    receive(asked.h, wordsFrame('No, thanks.'));
    expect(asked.h.flow.reasons()).toEqual(['cancelled']);
    expect(asked.h.flow.consents).toEqual([]);
  });
});

describe.each(KINDS)('[T06] a %s is confirmed at most once', (kind) => {
  const BOTH: readonly (readonly [string, (call: Armed) => void])[] = [
    ['yes and yes', (call) => arriveTogether(call.h, wordsFrame('Yes.'), wordsFrame('Yes.'))],
    [
      'yes and 1',
      (call) => arriveTogether(call.h, wordsFrame('Yes.'), { type: 'dtmf', digit: '1' }),
    ],
    [
      '1 and yes',
      (call) => arriveTogether(call.h, { type: 'dtmf', digit: '1' }, wordsFrame('Yes.')),
    ],
    ['yes and no', (call) => arriveTogether(call.h, wordsFrame('Yes.'), wordsFrame('No.'))],
  ];

  it.each(BOTH)('[T06] %s in one instant: one confirmation', (_t, both) => {
    const call = armed(kind);
    // The caller began in time, as the platform reported.
    speaksUpToWords(call);
    both(call);
    expectConfirmedOnce(call);
  });

  it('[T06] no and yes in one instant: none', () => {
    const call = armed(kind);
    speaksUpToWords(call);
    arriveTogether(call.h, wordsFrame('No.'), wordsFrame('Yes.'));
    expect(call.h.flow.consents).toEqual([]);
    expect(call.h.flow.reasons()).toEqual(['cancelled']);
  });

  it('[T06] a yes at the instant the time to answer ends confirms nothing', () => {
    const call = armed(kind);
    receive(call.h, callerSpeaks('on'));
    const left = call.opened.expiresAt - call.h.scheduler.now();
    call.h.scheduler.advanceBy(left);
    receive(call.h, wordsFrame('Yes.'));
    expect(call.h.flow.consents).toEqual([]);
    expect(call.h.flow.reasons()).toEqual(['expired']);
    expect(call.h.session.gate.pending()).toBeNull();
  });
});

describe('[T06] what is no answer', () => {
  it.each(['Yes', 'Yes.', 'Go ahead'])('[T06] the partial prompt "%s" is never a yes', (text) => {
    for (const kind of KINDS) {
      const call = armed(kind);
      call.h.scheduler.advanceBy(LATE_MS);
      receive(call.h, wordsFrame(text, false));
      for (const turnState of ['start', 'interim', 'end', 'started']) {
        receive(call.h, turnPrompt(text, { last: false, turnState }));
      }
      receive(call.h, wordsFrame(text, false));
      expectStillAsked(call);
      expect(resultsOf(call)).toEqual([]);
      expect(pendingOf(call.h).state).toBe('armed');
    }
  });

  it('[T06] the partial prompt "No" ends nothing', () => {
    const call = armed('draft');
    receive(call.h, wordsFrame('No', false));
    for (const turnState of ['start', 'interim', 'end', 'started']) {
      receive(call.h, turnPrompt('No', { last: false, turnState }));
    }
    expectStillAsked(call);
  });

  it.each([
    'Yes, but wait.',
    'Yes?',
    'Okay.',
    'Yes. No.',
    'One.',
    'Approve it.',
    'Yes, approve it.',
  ])('[T06] "%s" confirms and ends nothing, and is worked out as other words are', (text) => {
    for (const kind of KINDS) {
      const call = armed(kind);
      sayInTime(call, text);
      expectStillAsked(call);
      expect(call.h.flow.speeches).toEqual([text]);
    }
  });

  it('[T06] while speech interpretation is paused a yes and a no do nothing, and a 1 still confirms', () => {
    const h = buildWith(() => createScriptedPlaybackTracker(), { readsAnswers: true });
    h.flow.onKey = (key, session) => {
      pauseOnStar(key, session);
      if (key === '#') session.gate.begin(draftRequest(h.scheduler, { readback: READBACKS.draft }));
    };
    h.session.start();
    settle(h);
    press(h, '*', '#');
    expect(h.session.paused()).toBe(true);
    arm(h);
    h.scheduler.advanceBy(FIRST_START_MS);
    receive(h, callerSpeaks('on'));
    h.scheduler.advanceBy(SPOKEN_MS);
    receive(h, wordsFrame('No.'), callerSpeaks('on'));
    h.scheduler.advanceBy(SPOKEN_MS);
    receive(h, wordsFrame('Yes.'));
    expect(h.flow.gateAnswers).toEqual([]);
    expect(h.flow.speeches).toEqual([]);
    expect(h.flow.consents).toEqual([]);
    expect(pendingOf(h).state).toBe('armed');
    press(h, '1');
    expect(h.flow.consents).toHaveLength(1);
  });

  it('[T06] on a session that was given no way to read answers, a yes and a no are ordinary words', () => {
    const h = scriptedHarness();
    h.flow.onStarted = (session) => {
      session.gate.begin(draftRequest(h.scheduler, { readback: READBACKS.draft }));
    };
    h.session.start();
    arm(h);
    h.scheduler.advanceBy(FIRST_START_MS);
    receive(h, callerSpeaks('on'));
    h.scheduler.advanceBy(SPOKEN_MS);
    receive(h, wordsFrame('Yes.'), wordsFrame('No.'));
    expect(h.flow.speeches).toEqual(['Yes.', 'No.']);
    expect(h.flow.gateAnswers).toEqual([]);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toEqual([]);
  });

  it('[T06] with nothing pending a yes and a no are ordinary words', () => {
    const h = buildWith(() => createScriptedPlaybackTracker(), { readsAnswers: true });
    h.session.start();
    settle(h);
    receive(h, wordsFrame('Yes.'), wordsFrame('No.'));
    expect(h.flow.speeches).toEqual(['Yes.', 'No.']);
    expect(h.flow.gateAnswers).toEqual([]);
    expect(h.flow.consents).toEqual([]);
  });
});

describe('[T06] the log of a spoken answer', () => {
  it('[T06] holds fixed words for the answer and the result and no other field of its own, never what was said', () => {
    // Words of the closed list that no fixed line of the log holds.
    const RESULTS: readonly (readonly [string, (call: Armed) => void])[] = [
      ['consented', (call) => sayInTime(call, 'Yeah, go ahead.')],
      [
        'began-early',
        (call) => say(call, { text: 'Yeah, go ahead.', signs: [speaking(1)], wordsAt: SPOKEN_MS }),
      ],
      ['start-unknown', (call) => say(call, { text: 'Yeah, go ahead.', wordsAt: 1_000 })],
      ['cancelled', (call) => say(call, { text: 'Nope.', wordsAt: 1_000 })],
    ];
    for (const [result, act] of RESULTS) {
      const call = armed('draft');
      const before = call.h.log.lines.length;
      act(call);
      expect(resultsOf(call)).toEqual([result]);
      const logged = call.h.log.lines.slice(before).join('\n');
      const lines = call.h.log
        .records()
        .slice(before)
        .filter((line) => 'answer' in line);
      expect(lines.map((line) => [line['answer'], line['result']])).toEqual([
        [result === 'cancelled' ? 'no' : 'yes', result],
      ]);
      expect(logged).not.toMatch(/yeah|go ahead|nope/i);
      expect(lines.map((line) => line['event'])).toEqual(['spokenAnswer']);
      const known = new Set([
        'event',
        'level',
        'time',
        'pid',
        'hostname',
        'msg',
        'call',
        'answer',
        'result',
      ]);
      for (const line of lines) {
        expect(Object.keys(line).filter((key) => !known.has(key))).toEqual([]);
      }
    }
  });
});
