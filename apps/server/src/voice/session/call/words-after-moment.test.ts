import { CallHandleSchema, CallSidSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger, type LineCapture } from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  inbound,
  prompt,
  type Wire,
} from '../playback/test-support.js';
import type { CallFlow, CallSession, SpeechTurn } from '../types.js';
import { createCallSession } from './call-session.js';
import { TRACKERS, type Track } from './test-support.js';

/*
 * Which words the call session hands over marked, by the time at which they and their signs come
 * after the moment at which the flow says that speech starts afresh (docs/FEATURES.md, section 8
 * "Before pairing"; docs/TEST_PLAN.md, T15). The rule has its own tests in certainly-after.test.ts;
 * here the session has to give it the right times, and to know which sign reports a start.
 */

const GUARD_MS = 300;
/** Four words, which no log line may hold. */
const WORDS = 'how many marmalade jars';
/** How long after the moment four words must come, besides a start that was reported in time. */
const ENOUGH_MS = 4_920;
/** Times long after the moment. Words that come then are no newer for that alone. */
const LATE = [2_000, 4_399, 4_400, ENOUGH_MS, 60_000, 3_600_000];
const PARTIAL = prompt('how many', false);
/** The unfinished prompt with which the platform reports that the caller began to speak. */
const STARTED: Wire = { ...PARTIAL, turnState: 'start' };

interface Call {
  readonly session: CallSession;
  readonly turns: readonly SpeechTurn[];
  readonly capture: LineCapture;
  /** One message, so many milliseconds after the latest moment. */
  at(ms: number, wire: Wire): void;
  /** One final prompt, so many milliseconds after the latest moment. */
  says(ms: number, words?: string): void;
  /** The flow says that speech starts afresh: the moment that the times are counted from. */
  startsAfresh(): void;
}

function call(track: Track, guardMs = GUARD_MS): Call {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  const handle = CallHandleSchema.parse('callhandle');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const turns: SpeechTurn[] = [];
  const flow: CallFlow = {
    prompts: {
      consentUncertain: () => 'Nothing was sent.',
      answerNotCounted: () => 'Nothing was sent yet.',
      answerTooEarly: () => 'That came too early.',
      readbackStopped: () => 'The message was interrupted.',
      feedLoss: () => 'There is a connection problem.',
    },
    started: (session) => {
      session.input.setMode('conversation');
    },
    key: () => undefined,
    digitsCollected: () => undefined,
    speech: (turn) => {
      turns.push(turn);
    },
    consented: () => undefined,
    confirmationEnded: () => undefined,
    ended: () => undefined,
  };
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'f'.repeat(32)) },
    port: { open: true, send: () => true, close: () => undefined },
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: { consentGuardMs: guardMs, alertQuietMs: 1_500, coalesceMs: 750 },
    tracker: track(scheduler, logger),
    flow,
  });
  session.start();
  let moment = scheduler.now();
  const made: Call = {
    session,
    turns,
    capture,
    at(ms, wire) {
      scheduler.advanceBy(moment + ms - scheduler.now());
      session.onMessage(inbound(wire));
    },
    says(ms, words = WORDS) {
      made.at(ms, prompt(words));
    },
    startsAfresh() {
      session.input.speechStartsAfresh?.();
      moment = scheduler.now();
    },
  };
  return made;
}

/** Whether each turn handed over so far was marked as begun before. */
const marks = (c: Call): boolean[] => c.turns.map((turn) => turn.begunBefore === true);

/** The first words after a moment, with these signs, and whether they were marked. */
function marked(
  track: Track,
  signs: readonly (readonly [number, Wire])[],
  wordsAt: number,
  words = WORDS,
): boolean {
  const c = call(track);
  c.startsAfresh();
  for (const [ms, wire] of signs) c.at(ms, wire);
  c.says(wordsAt, words);
  expect(c.turns, 'the turn is handed over').toHaveLength(1);
  expect(c.turns[0]?.text).toBe(words);
  return marks(c)[0] === true;
}

/** The two reports that the caller began to speak. */
const STARTS: readonly (readonly [string, Wire])[] = [
  ['the event that the caller began to speak', CALLER_ON],
  ['an unfinished prompt with the start of the turn', STARTED],
];

/** Every sign that does not show when the caller began. */
const NO_START: readonly (readonly [string, Wire])[] = [
  ['the event that the caller stopped speaking', CALLER_OFF],
  ['a partial prompt', PARTIAL],
  ['an unfinished prompt from the middle of the turn', { ...PARTIAL, turnState: 'interim' }],
  ['an unfinished prompt from the end of the turn', { ...PARTIAL, turnState: 'end' }],
  ['an unfinished prompt with a turn state in capitals', { ...PARTIAL, turnState: 'START' }],
  ['an unfinished prompt with a turn state of another form', { ...PARTIAL, turnState: ['start'] }],
  ['an interruption by the caller’s voice', INTERRUPT],
  ['the event with no value', { type: 'info', name: 'clientSpeaking' }],
  ['the event with a value of another form', { ...CALLER_ON, value: true }],
  ['the event with a value in capitals', { ...CALLER_ON, value: 'ON' }],
  ['the event with the value of a start and a field more', { ...CALLER_ON, extra: 'on' }],
];

describe.each(TRACKERS)('[T15] the first words after the moment, with $name', ({ track }) => {
  it.each(STARTS)(
    '[T15] a known start, by %s: not marked from the guard window on, and marked 1 ms before that, however late the words come',
    (_name, start) => {
      expect(marked(track, [[299, start]], ENOUGH_MS)).toBe(true);
      expect(marked(track, [[300, start]], ENOUGH_MS)).toBe(false);
      expect(marked(track, [[299, start]], 60_000)).toBe(true);
      expect(marked(track, [[300, start]], 60_000)).toBe(false);
    },
  );

  it.each(STARTS)(
    '[T15] a known start, by %s: marked all the same when the words come sooner than 2,520 ms after the moment and 600 ms for each word, a digit counted as two words',
    (_name, start) => {
      for (const [words, limit] of [
        ['yes', 3_120],
        [WORDS, 4_920],
        ['482156', 9_720],
        ['It is 121', 7_320],
      ] as const) {
        for (const signAt of [300, 1_000, limit - 51]) {
          expect(marked(track, [[signAt, start]], limit - 1, words), words).toBe(true);
          expect(marked(track, [[signAt, start]], limit, words), words).toBe(false);
        }
      }
    },
  );

  it.each(NO_START)(
    '[T15] a first sign that is no start, %s: marked however long after the guard window it came, and however late the words come, as inside that window',
    (_name, sign) => {
      expect(marked(track, [[299, sign]], 1_100)).toBe(true);
      expect(marked(track, [[300, sign]], 1_100)).toBe(true);
      expect(marked(track, [[299, sign]], 60_000)).toBe(true);
      for (const signAt of [300, 1_000, 4_349]) {
        for (const wordsAt of [4_399, 4_400, 3_600_000]) {
          expect(
            marked(track, [[signAt, sign]], wordsAt),
            `${String(signAt)} and ${String(wordsAt)}`,
          ).toBe(true);
        }
      }
    },
  );

  it.each(NO_START)(
    '[T15] a report that the caller began to speak shows no start when it follows another sign: %s',
    (_name, sign) => {
      for (const [, start] of STARTS) {
        const signs = [
          [300, sign],
          [400, start],
        ] as const;
        for (const wordsAt of [1_100, ...LATE]) {
          expect(marked(track, signs, wordsAt), String(wordsAt)).toBe(true);
        }
        expect(marked(track, signs.slice(1), ENOUGH_MS), 'and does when it is the first').toBe(
          false,
        );
      }
    },
  );

  it('[T15] of the two reports the first decides, whichever it is: a second one makes a start neither later nor earlier', () => {
    for (const [first, second] of [
      [CALLER_ON, STARTED],
      [STARTED, CALLER_ON],
      [CALLER_ON, CALLER_ON],
      [STARTED, STARTED],
    ] as const) {
      const signs = (at: number) =>
        [
          [at, first],
          [900, second],
        ] as const;
      expect(marked(track, signs(299), ENOUGH_MS)).toBe(true);
      expect(marked(track, signs(300), ENOUGH_MS)).toBe(false);
    }
  });

  it('[T15] a final prompt is no sign, whatever its turn state: with nothing before it the words are marked however late they come', () => {
    for (const turnState of ['start', 'interim', 'end', 'other', undefined]) {
      for (const wordsAt of [300, ...LATE]) {
        const c = call(track);
        c.startsAfresh();
        c.at(wordsAt, turnState === undefined ? prompt(WORDS) : { ...prompt(WORDS), turnState });
        expect(marks(c), `${String(turnState)} at ${String(wordsAt)}`).toEqual([true]);
      }
    }
  });

  it('[T15] an interruption by the caller’s voice after the guard window, and the words 50 ms later: marked', () => {
    expect(marked(track, [[300, INTERRUPT]], 350)).toBe(true);
    const signAt = ENOUGH_MS - 50;
    expect(marked(track, [[signAt, INTERRUPT]], ENOUGH_MS)).toBe(true);
    expect(
      marked(track, [[signAt, CALLER_ON]], ENOUGH_MS),
      'where the report of a start is enough',
    ).toBe(false);
  });

  it('[T15] the first sign decides, and not a later one', () => {
    const signs = [
      [299, CALLER_ON],
      [900, PARTIAL],
      [1_099, CALLER_OFF],
    ] as const;
    expect(marked(track, signs, ENOUGH_MS)).toBe(true);
    expect(marked(track, signs.slice(1), ENOUGH_MS)).toBe(true);
    expect(marked(track, [[300, CALLER_ON], ...signs.slice(1)], ENOUGH_MS)).toBe(false);
  });

  it('[T15] a first sign 50 ms before the words shows the start, and one 49 ms before does not', () => {
    expect(marked(track, [[ENOUGH_MS - 50, CALLER_ON]], ENOUGH_MS)).toBe(false);
    expect(marked(track, [[ENOUGH_MS - 49, CALLER_ON]], ENOUGH_MS)).toBe(true);
    // The two events and the words together, as live calls have also shown them.
    expect(
      marked(
        track,
        [
          [5_000, CALLER_ON],
          [5_000, CALLER_OFF],
        ],
        5_003,
      ),
    ).toBe(true);
  });

  it('[T15] an unknown start: marked however late the words come, and however many or few they are', () => {
    for (const wordsAt of LATE) {
      expect(marked(track, [], wordsAt), String(wordsAt)).toBe(true);
      expect(marked(track, [[wordsAt - 1, CALLER_ON]], wordsAt), String(wordsAt)).toBe(true);
      expect(marked(track, [], wordsAt, 'yes'), String(wordsAt)).toBe(true);
    }
    expect(marked(track, [], 5_599, '482156')).toBe(true);
    expect(marked(track, [], 5_600, '482156')).toBe(true);
    expect(marked(track, [], 0), 'words at the moment itself').toBe(true);
  });

  it('[T15] words that come inside the guard window make the words after them no newer: those are judged in the same way, and marked too', () => {
    const c = call(track);
    c.startsAfresh();
    c.says(0);
    c.says(0);
    c.at(1, CALLER_ON);
    c.says(2);
    expect(marks(c)).toEqual([true, true, true]);
  });

  it('[T15] once words have come 2,520 ms after the moment or later, none after them is marked, however soon they come and whatever their signs', () => {
    for (const firstAt of [2_520, 5_000]) {
      const c = call(track);
      c.startsAfresh();
      c.says(firstAt);
      c.says(firstAt);
      c.at(firstAt + 1, INTERRUPT);
      c.says(firstAt + 2);
      expect(marks(c), String(firstAt)).toEqual([true, false, false]);
    }
    for (const firstAt of [299, 300, 1_000, 2_519]) {
      const oneSooner = call(track);
      oneSooner.startsAfresh();
      oneSooner.says(firstAt);
      oneSooner.says(2_520);
      oneSooner.says(2_520);
      expect(marks(oneSooner), String(firstAt)).toEqual([true, true, false]);
    }
  });

  it('[T15] two sentences begun before the moment, whose words both come inside the guard window: both are marked, and so is the next unless its start is reported 2,520 ms after them or later', () => {
    for (const signsBefore of [[], [CALLER_ON]]) {
      for (const [startAt, mark] of [
        [700, true],
        [2_818, true],
        [2_819, false],
      ] as const) {
        const c = call(track);
        for (const sign of signsBefore) c.at(0, sign);
        c.at(500, PARTIAL);
        c.startsAfresh();
        c.says(100);
        c.says(299);
        c.at(startAt, CALLER_ON);
        c.says(startAt + ENOUGH_MS);
        expect(marks(c), String(startAt)).toEqual([true, true, mark]);
      }
    }
  });

  it('[T15] of two sentences begun before the moment, the second is marked too when its words come later than the guard window', () => {
    const c = call(track);
    c.at(0, CALLER_ON);
    c.startsAfresh();
    c.says(100);
    c.at(150, CALLER_ON);
    c.says(3_000);
    c.says(3_000);
    expect(marks(c)).toEqual([true, true, false]);
  });

  it('[T15] a pause between: words dropped in it count as any others, by the time at which they came; signs in it count', () => {
    const dropped = call(track);
    dropped.startsAfresh();
    dropped.session.setPaused(true);
    dropped.says(100);
    expect(dropped.turns, 'dropped while paused').toEqual([]);
    dropped.session.setPaused(false);
    dropped.says(200);
    expect(marks(dropped)).toEqual([true]);

    for (const [droppedAt, mark] of [
      [300, true],
      [2_519, true],
      [2_520, false],
    ] as const) {
      const droppedLater = call(track);
      droppedLater.startsAfresh();
      droppedLater.session.setPaused(true);
      droppedLater.says(droppedAt);
      expect(droppedLater.turns, 'dropped while paused').toEqual([]);
      droppedLater.session.setPaused(false);
      droppedLater.says(droppedAt + 100);
      expect(marks(droppedLater), String(droppedAt)).toEqual([mark]);
    }

    const nothingSaid = call(track);
    nothingSaid.startsAfresh();
    nothingSaid.session.setPaused(true);
    nothingSaid.session.setPaused(false);
    nothingSaid.says(200);
    expect(marks(nothingSaid), 'a pause alone makes no words new').toEqual([true]);

    for (const [signAt, mark] of [
      [299, true],
      [300, false],
    ] as const) {
      const begun = call(track);
      begun.startsAfresh();
      begun.session.setPaused(true);
      begun.at(signAt, CALLER_ON);
      begun.session.setPaused(false);
      begun.says(ENOUGH_MS);
      expect(marks(begun), `a sign ${String(signAt)} ms after the moment, while paused`).toEqual([
        mark,
      ]);
    }
  });

  it('[T15] a second moment on the same call is judged from its own time, and words used before it do not count for it', () => {
    const c = call(track);
    c.startsAfresh();
    c.at(300, CALLER_ON);
    c.says(ENOUGH_MS);
    c.says(5_000);

    c.startsAfresh();
    c.says(100);
    c.says(200);

    // A sign between two moments is before the later one, though after the earlier.
    c.startsAfresh();
    c.at(5_000, CALLER_ON);
    c.startsAfresh();
    c.says(60_000);

    c.startsAfresh();
    c.at(2_520, CALLER_ON);
    c.says(ENOUGH_MS);
    expect(marks(c)).toEqual([false, false, true, true, true, false]);
  });

  it('[T15] a flow that never says that speech starts afresh gets no words marked', () => {
    const c = call(track);
    c.at(0, CALLER_ON);
    c.says(1);
    c.says(1);
    expect(marks(c)).toEqual([false, false]);
  });

  it('[T15] the log is the same for marked words and for words that are not, whatever their number and their time', () => {
    const logOf = (wordsAt: number, words: string): unknown[] => {
      const c = call(track);
      c.startsAfresh();
      c.says(wordsAt, words);
      expect(c.capture.textWithoutLoggerNumbers()).not.toMatch(/marmalade|jars/i);
      return c.capture.records().map((record) => ({ ...record, time: 0 }));
    };
    const logs = [
      logOf(0, WORDS),
      logOf(4_399, WORDS),
      logOf(4_400, WORDS),
      logOf(100, 'marmalade'),
    ];
    for (const log of logs) expect(log).toEqual(logs[0]);

    const logAfterStart = (startAt: number): unknown[] => {
      const c = call(track);
      c.startsAfresh();
      c.at(startAt, STARTED);
      c.says(ENOUGH_MS);
      expect(marks(c)).toEqual([startAt < 300]);
      expect(c.capture.textWithoutLoggerNumbers()).not.toMatch(/marmalade|jars|how many/i);
      return c.capture.records().map((record) => ({ ...record, time: 0 }));
    };
    expect(logAfterStart(300)).toEqual(logAfterStart(299));
  });
});

describe('[T15] the guard window of the call', () => {
  /** Whether words with a known start at this time are marked, with this guard window. */
  const markedFrom = (guardMs: number, signAt: number): boolean => {
    const [first] = TRACKERS;
    if (first === undefined) throw new Error('expected a tracker');
    const c = call(first.track, guardMs);
    c.startsAfresh();
    c.at(signAt, CALLER_ON);
    c.says(5_000);
    return marks(c)[0] === true;
  };

  /** Whether words that come at once after others of this time are marked, with this window. */
  const markedAfterWordsAt = (guardMs: number, earlierAt: number): boolean => {
    const [first] = TRACKERS;
    if (first === undefined) throw new Error('expected a tracker');
    const c = call(first.track, guardMs);
    c.startsAfresh();
    c.says(earlierAt);
    c.says(earlierAt);
    return marks(c)[1] === true;
  };

  it('[T15] a known start is judged with the window the session was given, when that is longer than 300 ms', () => {
    expect(markedFrom(1_000, 999)).toBe(true);
    expect(markedFrom(1_000, 1_000)).toBe(false);
  });

  it('[T15] words after others are new once those came 2,520 ms after the moment, or the window the session was given when that is longer', () => {
    expect(markedAfterWordsAt(1_000, 1_000)).toBe(true);
    expect(markedAfterWordsAt(1_000, 2_519)).toBe(true);
    expect(markedAfterWordsAt(1_000, 2_520)).toBe(false);
    expect(markedAfterWordsAt(3_000, 2_999)).toBe(true);
    expect(markedAfterWordsAt(3_000, 3_000)).toBe(false);
  });

  it('[T15] with a guard window of 1 ms, which the configuration allows, everything is judged as with 300 ms', () => {
    for (const guardMs of [1, 300]) {
      expect(markedFrom(guardMs, 1), String(guardMs)).toBe(true);
      expect(markedFrom(guardMs, 299), String(guardMs)).toBe(true);
      expect(markedFrom(guardMs, 300), String(guardMs)).toBe(false);
      expect(markedAfterWordsAt(guardMs, 1), String(guardMs)).toBe(true);
      expect(markedAfterWordsAt(guardMs, 300), String(guardMs)).toBe(true);
      expect(markedAfterWordsAt(guardMs, 2_519), String(guardMs)).toBe(true);
      expect(markedAfterWordsAt(guardMs, 2_520), String(guardMs)).toBe(false);
    }
  });
});
