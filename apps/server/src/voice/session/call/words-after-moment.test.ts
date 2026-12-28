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
 * Which first words the call session hands over marked, by the time at which they and their signs
 * come after the moment at which the flow says that speech starts afresh (docs/FEATURES.md, section 8
 * "Before pairing"; docs/TEST_PLAN.md, T15). The rule has its own tests in certainly-after.test.ts;
 * here the session has to give it the right times.
 */

const GUARD_MS = 300;
/** Four words, which no log line may hold. */
const WORDS = 'how many marmalade jars';
/** How long after the moment four words are certain to be new when it is not known how they began. */
const CERTAIN_MS = 4_400;
const PARTIAL = prompt('how many', false);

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

describe.each(TRACKERS)('[T15] the first words after the moment, with $name', ({ track }) => {
  it.each([
    ['the event that the caller began to speak', CALLER_ON],
    ['the event that the caller stopped speaking', CALLER_OFF],
    ['a partial prompt', PARTIAL],
    ['an interruption by the caller’s voice', INTERRUPT],
  ])(
    '[T15] a known start, by %s: not marked from the guard window on, and marked 1 ms before that, however late the words come',
    (_name, sign) => {
      expect(marked(track, [[299, sign]], 1_100)).toBe(true);
      expect(marked(track, [[300, sign]], 1_100)).toBe(false);
      expect(marked(track, [[299, sign]], 60_000)).toBe(true);
    },
  );

  it('[T15] the first sign decides, and not a later one', () => {
    const signs = [
      [299, CALLER_ON],
      [900, PARTIAL],
      [1_099, CALLER_OFF],
    ] as const;
    expect(marked(track, signs, 1_100)).toBe(true);
    expect(marked(track, signs.slice(1), 1_100)).toBe(false);
  });

  it('[T15] a first sign 50 ms before the words shows the start, and one 49 ms before does not', () => {
    expect(marked(track, [[1_050, CALLER_ON]], 1_100)).toBe(false);
    expect(marked(track, [[1_051, CALLER_ON]], 1_100)).toBe(true);
    // The two events and the words together, as live calls have also shown them.
    expect(
      marked(
        track,
        [
          [3_000, CALLER_ON],
          [3_000, CALLER_OFF],
        ],
        3_003,
      ),
    ).toBe(true);
  });

  it('[T15] an unknown start: marked until 2 seconds and 600 ms for each word have passed, a digit counted as a word', () => {
    for (const signs of [[], [[CERTAIN_MS - 1, CALLER_ON]]] as const) {
      expect(marked(track, signs, CERTAIN_MS - 1)).toBe(true);
      expect(marked(track, signs, CERTAIN_MS)).toBe(false);
    }
    expect(marked(track, [], 5_599, '482156')).toBe(true);
    expect(marked(track, [], 5_600, '482156')).toBe(false);
    expect(marked(track, [], 0), 'words at the moment itself').toBe(true);
  });

  it('[T15] the words after them are never marked, however soon they come and whatever their signs', () => {
    const c = call(track);
    c.startsAfresh();
    c.says(0);
    c.says(0);
    c.at(1, CALLER_ON);
    c.says(2);
    expect(marks(c)).toEqual([true, false, false]);
  });

  it('[T15] a pause between: words dropped in it are the first ones, and the next are not marked; signs in it count', () => {
    const dropped = call(track);
    dropped.startsAfresh();
    dropped.session.setPaused(true);
    dropped.says(100);
    expect(dropped.turns, 'dropped while paused').toEqual([]);
    dropped.session.setPaused(false);
    dropped.says(200);
    expect(marks(dropped)).toEqual([false]);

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
      begun.says(1_100);
      expect(marks(begun), `a sign ${String(signAt)} ms after the moment, while paused`).toEqual([
        mark,
      ]);
    }
  });

  it('[T15] a second moment on the same call is judged from its own time, and words used before it do not count for it', () => {
    const c = call(track);
    c.startsAfresh();
    c.at(300, CALLER_ON);
    c.says(1_000);
    c.says(1_500);

    c.startsAfresh();
    c.says(100);
    c.says(200);

    // A sign between two moments is before the later one, though after the earlier.
    c.startsAfresh();
    c.at(5_000, CALLER_ON);
    c.startsAfresh();
    c.says(60_000);

    c.startsAfresh();
    c.at(300, CALLER_ON);
    c.says(350);
    expect(marks(c)).toEqual([false, false, true, false, true, false]);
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
      logOf(CERTAIN_MS - 1, WORDS),
      logOf(CERTAIN_MS, WORDS),
      logOf(100, 'marmalade'),
    ];
    for (const log of logs) expect(log).toEqual(logs[0]);
  });
});

describe('[T15] the guard window of the call', () => {
  it('[T15] a known start is judged with the window the session was given', () => {
    const [first] = TRACKERS;
    if (first === undefined) throw new Error('expected a tracker');
    for (const [signAt, mark] of [
      [999, true],
      [1_000, false],
    ] as const) {
      const c = call(first.track, 1_000);
      c.startsAfresh();
      c.at(signAt, CALLER_ON);
      c.says(5_000);
      expect(marks(c)).toEqual([mark]);
    }
  });
});
