import { CallHandleSchema, CallSidSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger, type LineCapture } from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_OFF,
  SPEECH_ON,
  inbound,
  keyPress,
  prompt,
  type Wire,
} from '../playback/test-support.js';
import type { CallFlow, CallSession, SpeechTurn } from '../types.js';
import { createCallSession } from './call-session.js';
import { createOpenSpeech } from './open-speech.js';
import { TRACKERS, type Track } from './test-support.js';

/*
 * Whether a caller utterance began before the call flow said that speech starts afresh
 * (docs/FEATURES.md, section 8 "Before pairing"; docs/TEST_PLAN.md, T15): alone, and as the call
 * session hands a final prompt to its flow.
 */

/** Words that no log line may hold. */
const WORDS = 'how many marmalade jars';
const PARTIAL = prompt('how many', false);
/** The unfinished prompt with which the platform reports that the caller began to speak. */
const STARTED: Wire = { ...PARTIAL, turnState: 'start' };
const FINAL = prompt(WORDS);

/** The guard window, as the default configuration gives it. */
const GUARD_MS = 300;
/**
 * How long the call goes on after the flow says that speech starts afresh, before anything comes: a
 * start that is reported then is known, also when other words came right before that.
 */
const PAUSE_MS = 2_520;
/** How long the words of an utterance take to come, after whatever came before them. */
const SPEAKING_MS = 5_000;

/** The signs of a call with a clock, on which time passes as it does when a caller speaks. */
function openSpeechOfCall() {
  const clock = createFakeScheduler(1_000_000);
  const open = createOpenSpeech({ clock, guardMs: GUARD_MS });
  return {
    sign: (reportsStart = true): void => {
      open.sign(reportsStart);
    },
    startsAfresh: (): void => {
      open.startsAfresh();
      clock.advanceBy(PAUSE_MS);
    },
    ended: (): boolean => {
      clock.advanceBy(SPEAKING_MS);
      return open.ended(WORDS).begunBefore;
    },
  };
}

describe('[T15] the signs of an utterance that is open', () => {
  it('[T15] an utterance with a sign of it before the flow says that speech starts afresh, or with no sign at all, may have begun before; one whose start is reported after it did not', () => {
    const open = openSpeechOfCall();
    expect(open.ended(), 'nothing was marked').toBe(false);
    open.sign();
    open.startsAfresh();
    expect(open.ended(), 'a sign, then the mark').toBe(true);

    open.startsAfresh();
    open.sign();
    expect(open.ended(), 'the mark, then a sign').toBe(false);
    open.startsAfresh();
    expect(open.ended(), 'no sign at all').toBe(true);
  });

  it('[T15] only the utterance that was open is marked: the one after it starts from nothing', () => {
    const open = openSpeechOfCall();
    open.sign();
    open.sign();
    open.startsAfresh();
    open.sign();
    expect(open.ended()).toBe(true);
    expect(open.ended()).toBe(false);
    open.sign();
    expect(open.ended()).toBe(false);
  });

  it('[T15] a final prompt ends the utterance before the mark: the next one did not begin before', () => {
    const open = openSpeechOfCall();
    open.sign();
    expect(open.ended()).toBe(false);
    open.startsAfresh();
    open.sign();
    expect(open.ended()).toBe(false);
  });

  it('[T15] what the first sign was is kept with its time, until a final prompt, and a later sign changes neither', () => {
    // Words well after the mark: only a known start can make them new.
    const marked = (first: boolean, then: boolean, finalFirst = false): boolean => {
      const clock = createFakeScheduler(1_000_000);
      const open = createOpenSpeech({ clock, guardMs: GUARD_MS });
      if (finalFirst) {
        open.sign(first);
        open.ended(WORDS);
      }
      open.startsAfresh();
      clock.advanceBy(PAUSE_MS);
      if (!finalFirst) open.sign(first);
      open.sign(then);
      clock.advanceBy(PAUSE_MS);
      return open.ended(WORDS).begunBefore;
    };
    expect(marked(true, false), 'the report of the start, then another sign').toBe(false);
    expect(marked(false, true), 'another sign, then the report').toBe(true);
    expect(marked(false, true, true), 'the other sign was of the utterance before').toBe(false);
  });

  it('[T15] a final prompt before the mark, or in the same moment, is none since the mark', () => {
    const clock = createFakeScheduler(1_000_000);
    const open = createOpenSpeech({ clock, guardMs: GUARD_MS });
    const ended = (): boolean => open.ended(WORDS).begunBefore;
    open.startsAfresh();
    clock.advanceBy(60_000);
    expect(ended(), 'with no sign of it, however late it comes').toBe(true);
    open.startsAfresh();
    expect(ended(), 'the one before the mark makes nothing new').toBe(true);
    clock.advanceBy(2_519);
    expect(ended(), 'nor does the one in the moment of the mark').toBe(true);
    clock.advanceBy(1);
    expect(ended(), 'nor the one 2,519 ms after it').toBe(true);
    expect(ended(), 'the one 2,520 ms after it does').toBe(false);
  });

  describe('[T15] a final prompt without a single word', () => {
    const WORDLESS = ['', ' \n ', '...', '?!'];
    /** A call on which the mark was made just now. */
    const atMark = () => {
      const clock = createFakeScheduler(1_000_000);
      const open = createOpenSpeech({ clock, guardMs: GUARD_MS });
      return { clock, open, moment: clock.now() };
    };

    it('[T15] proves nothing: however long after the mark it came, words with no sign of their own are not new, and as a yes they count by their own time alone, as without it', () => {
      for (const wordless of [null, ...WORDLESS]) {
        // The four words come 100 ms later: late enough for a yes from 4,920 ms on.
        for (const [wordlessAt, began] of [
          [0, 'unknown'],
          [2_519, 'unknown'],
          [2_520, 'unknown'],
          [4_819, 'unknown'],
          [4_820, 'after'],
          [60_000, 'after'],
        ] as const) {
          const { clock, open, moment } = atMark();
          open.startsAfresh();
          clock.advanceBy(wordlessAt);
          if (wordless !== null) open.ended(wordless);
          clock.advanceBy(100);
          const ended = open.ended(WORDS);
          expect(ended.begunBefore, String(wordlessAt)).toBe(true);
          expect(ended.began(moment), String(wordlessAt)).toBe(began);
        }
      }
    });

    it('[T15] lets no sign go: the first sign before it stays that of the words that follow, whatever is reported after it', () => {
      for (const wordless of WORDLESS) {
        for (const [first, began] of [
          [true, 'early'],
          [false, 'early'],
        ] as const) {
          const { clock, open, moment } = atMark();
          open.sign(first);
          open.startsAfresh();
          clock.advanceBy(PAUSE_MS);
          open.ended(wordless);
          clock.advanceBy(PAUSE_MS);
          open.sign(true);
          clock.advanceBy(SPEAKING_MS);
          const ended = open.ended(WORDS);
          expect(ended.begunBefore).toBe(true);
          expect(ended.began(moment)).toBe(began);
          clock.advanceBy(1);
          expect(open.ended(WORDS).begunBefore, 'the words have taken it').toBe(false);
        }
      }
    });

    it('[T15] leaves the time of the last words as it was: a start that is reported soon after those shows nothing, and one that is reported soon after the empty prompt alone is known', () => {
      for (const wordless of WORDLESS) {
        for (const [wordsBefore, marked] of [
          [true, true],
          [false, false],
        ] as const) {
          const { clock, open } = atMark();
          open.startsAfresh();
          if (wordsBefore) open.ended(WORDS);
          clock.advanceBy(2_420);
          open.ended(wordless);
          clock.advanceBy(99);
          open.sign(true);
          clock.advanceBy(SPEAKING_MS);
          expect(open.ended(WORDS).begunBefore).toBe(marked);
        }
      }
    });

    it('[T15] is itself judged as words are, from its own first sign and the last words', () => {
      const { clock, open, moment } = atMark();
      open.startsAfresh();
      clock.advanceBy(PAUSE_MS);
      const unsigned = open.ended('');
      expect(unsigned.begunBefore, 'no sign').toBe(true);
      expect(unsigned.began(moment), 'no sign, 2,520 ms after the moment').toBe('after');
      expect(unsigned.began(moment + 1), 'and 1 ms sooner after it').toBe('unknown');
      open.sign(true);
      clock.advanceBy(PAUSE_MS);
      expect(open.ended('').began(moment), 'a start that was reported in time').toBe('after');
      expect(open.ended('').began(clock.now()), 'a sign from before the moment').toBe('early');
    });
  });

  it('[T15] a start that is reported less than 2,520 ms after a final prompt makes nothing new, with the mark before that prompt, at it or after it', () => {
    const marked = (markAfterFinalMs: number, reportAfterFinalMs: number): boolean => {
      const clock = createFakeScheduler(1_000_000);
      const open = createOpenSpeech({ clock, guardMs: GUARD_MS });
      if (markAfterFinalMs < 0) open.startsAfresh();
      clock.advanceBy(Math.max(-markAfterFinalMs, 0));
      open.ended(WORDS);
      clock.advanceBy(Math.max(markAfterFinalMs, 0));
      if (markAfterFinalMs >= 0) open.startsAfresh();
      clock.advanceBy(reportAfterFinalMs - Math.max(markAfterFinalMs, 0));
      open.sign(true);
      clock.advanceBy(SPEAKING_MS);
      return open.ended(WORDS).begunBefore;
    };
    for (const markAfterFinalMs of [-2_519, -300, 0, 200, 1_000]) {
      expect(marked(markAfterFinalMs, 2_519), `2,519 ms, ${String(markAfterFinalMs)}`).toBe(true);
      expect(marked(markAfterFinalMs, 2_520), `2,520 ms, ${String(markAfterFinalMs)}`).toBe(false);
    }
  });

  it('[T15] a start that is reported makes nothing new when the words come sooner after the mark than 2,520 ms and 600 ms for each word: the number of the words handed in decides', () => {
    const marked = (words: string, wordsAt: number): boolean => {
      const clock = createFakeScheduler(1_000_000);
      const open = createOpenSpeech({ clock, guardMs: GUARD_MS });
      open.startsAfresh();
      clock.advanceBy(GUARD_MS);
      open.sign(true);
      clock.advanceBy(wordsAt - GUARD_MS);
      return open.ended(words).begunBefore;
    };
    for (const [words, limit] of [
      ['yes', 3_120],
      [WORDS, 4_920],
      ['482156', 9_720],
      ['It is 121', 7_320],
    ] as const) {
      expect(marked(words, limit - 1), words).toBe(true);
      expect(marked(words, limit), words).toBe(false);
    }
  });
});

interface Call {
  readonly session: CallSession;
  /** Every final utterance the flow was handed, oldest first. */
  readonly turns: SpeechTurn[];
  /** What the flow was told besides, in order. */
  readonly told: string[];
  readonly capture: LineCapture;
  /** What the flow does as it is handed a final utterance. */
  onSpeech: () => void;
  /** Messages arrive one after another, a final prompt once its words have been spoken. */
  hear(...wires: readonly Wire[]): void;
  /** The flow says that speech starts afresh, as from a step of its own, and a moment passes. */
  startsAfresh(): void;
}

function call(track: Track): Call {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  const handle = CallHandleSchema.parse('callhandle');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const turns: SpeechTurn[] = [];
  const told: string[] = [];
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
    key: () => told.push('key'),
    digitsCollected: () => undefined,
    speech: (turn) => {
      turns.push(turn);
      made.onSpeech();
    },
    consented: () => undefined,
    confirmationEnded: () => undefined,
    callerActive: () => told.push('caller active'),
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
    timing: { consentGuardMs: GUARD_MS, alertQuietMs: 1_500, coalesceMs: 750 },
    tracker: track(scheduler, logger),
    flow,
  });
  const made: Call = {
    session,
    turns,
    told,
    capture,
    onSpeech: () => undefined,
    hear: (...wires) => {
      for (const wire of wires) {
        if (wire === FINAL) scheduler.advanceBy(SPEAKING_MS);
        session.onMessage(inbound(wire));
      }
    },
    startsAfresh: () => {
      expect(typeof session.input.speechStartsAfresh, 'the session takes it').toBe('function');
      session.input.speechStartsAfresh?.();
      scheduler.advanceBy(PAUSE_MS);
    },
  };
  session.start();
  return made;
}

/** Whether each turn handed to the flow so far was marked as begun before. */
const marks = (c: Call): boolean[] => c.turns.map((turn) => turn.begunBefore === true);

describe.each(TRACKERS)('[T15] a call with $name', ({ track }) => {
  const SIGNS: readonly (readonly [string, readonly Wire[]])[] = [
    ['a partial prompt', [PARTIAL]],
    ['an interruption by the caller’s voice', [INTERRUPT]],
    ['the event that the caller began to speak', [CALLER_ON]],
    ['the event that the caller stopped speaking', [CALLER_OFF]],
    ['the event with a value that cannot be read', [{ type: 'info', name: 'clientSpeaking' }]],
    ['an unfinished prompt with the start of the turn', [STARTED]],
    ['all of them', [CALLER_ON, STARTED, INTERRUPT, PARTIAL, CALLER_OFF]],
  ];

  it.each(SIGNS)(
    '[T15] with %s before the flow says that speech starts afresh, the final prompt after it is handed over marked as begun before, and the next one is not',
    (_name, signs) => {
      const c = call(track);
      c.hear(...signs);
      c.startsAfresh();
      c.hear(FINAL);
      c.hear(CALLER_ON, PARTIAL, CALLER_OFF, FINAL);
      expect(marks(c)).toEqual([true, false]);
      expect(c.turns[0]?.text, 'the words are handed over as ever').toBe(WORDS);
      expect(Object.isFrozen(c.turns[0])).toBe(true);
      expect(c.capture.textWithoutLoggerNumbers()).not.toMatch(/marmalade/i);
    },
  );

  it.each([
    ['the event', [CALLER_ON, INTERRUPT, PARTIAL, CALLER_OFF, FINAL]],
    ['the unfinished prompt', [STARTED, INTERRUPT, PARTIAL, CALLER_OFF, FINAL]],
  ])(
    '[T15] signs that come well after it, and well before the words, mark nothing when the first is a report of a start: %s',
    (_name, wires) => {
      const c = call(track);
      c.startsAfresh();
      c.hear(...wires);
      expect(marks(c)).toEqual([false]);
      expect('begunBefore' in (c.turns[0] ?? {}), 'the turn has no such member').toBe(false);
    },
  );

  it('[T15] an utterance that ended before it leaves no sign to the next, and makes it no newer: that one is judged by its own', () => {
    const c = call(track);
    c.hear(CALLER_ON, PARTIAL, CALLER_OFF, FINAL);
    c.startsAfresh();
    c.hear(FINAL);
    c.startsAfresh();
    c.hear(CALLER_ON, FINAL);
    expect(marks(c)).toEqual([false, true, false]);
  });

  it('[T15] a key is no sign of speech, nor is what the platform reports of the call’s own speech', () => {
    const c = call(track);
    c.hear(keyPress('3'), SPEECH_ON, SPEECH_OFF, { type: 'info', name: 'somethingElse' });
    expect(c.told).toContain('key');
    c.startsAfresh();
    c.hear(CALLER_ON, FINAL);
    expect(marks(c), 'the first sign is the one after it').toEqual([false]);
  });

  it('[T15] an interrupt that reports what a key cut off is no sign either; one that may be the voice’s is', () => {
    const byKey = call(track);
    byKey.hear(SPEECH_ON, keyPress('3'), SPEECH_OFF, INTERRUPT);
    byKey.startsAfresh();
    byKey.hear(CALLER_ON, FINAL);
    expect(marks(byKey)).toEqual([false]);

    const byVoice = call(track);
    byVoice.hear(SPEECH_ON, keyPress('3'), INTERRUPT);
    byVoice.startsAfresh();
    byVoice.hear(CALLER_ON, FINAL);
    expect(marks(byVoice)).toEqual([true]);
  });

  it('[T15] speech paused for a part of the utterance changes nothing: a sign while paused counts, and so does one before the pause', () => {
    const whilePaused = call(track);
    whilePaused.session.setPaused(true);
    whilePaused.hear(PARTIAL);
    whilePaused.startsAfresh();
    whilePaused.session.setPaused(false);
    whilePaused.hear(FINAL);
    expect(marks(whilePaused)).toEqual([true]);

    const pausedAfter = call(track);
    pausedAfter.hear(CALLER_ON);
    pausedAfter.startsAfresh();
    pausedAfter.session.setPaused(true);
    pausedAfter.hear(PARTIAL, INTERRUPT);
    pausedAfter.session.setPaused(false);
    pausedAfter.hear(FINAL, FINAL);
    expect(marks(pausedAfter)).toEqual([true, false]);
  });

  it('[T15] an utterance that ends while speech is paused is dropped, and is over: the next one is not marked', () => {
    const c = call(track);
    c.hear(PARTIAL);
    c.startsAfresh();
    c.session.setPaused(true);
    c.hear(FINAL);
    expect(c.turns, 'its words go nowhere').toEqual([]);
    c.session.setPaused(false);
    c.hear(FINAL);
    expect(marks(c)).toEqual([false]);
  });

  it('[T15] said by the flow as it is handed a final prompt, it marks neither those words nor the next', () => {
    const c = call(track);
    c.onSpeech = () => {
      c.startsAfresh();
    };
    c.hear(CALLER_ON, PARTIAL, CALLER_OFF, FINAL);
    c.onSpeech = () => undefined;
    c.hear(CALLER_ON, FINAL);
    expect(marks(c)).toEqual([false, false]);
  });
});
