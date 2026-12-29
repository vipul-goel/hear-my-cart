import { beforeEach, describe, expect, it } from 'vitest';

import { createScriptedPlaybackTracker } from '../playback/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  keyPress,
  piece,
  prompt,
  sentencesOf,
} from '../playback/test-support.js';
import type { ScriptedPlaybackTracker, SpeechTurn } from '../types.js';
import { ANSWER_AWAITED_MS } from './silence.js';
import {
  FIRST_PIECE,
  GUARD_MS,
  LAST_PIECE,
  NOT_COUNTED,
  READBACK,
  UNCERTAIN,
  WELL_AFTER_MS,
  eventTracker,
  harness,
  pending,
  spokenForMs,
  type CallHarness,
  type Track,
} from './test-support.js';

/*
 * A question that the flow asks back about words that it took very long over, on a whole call
 * (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06). Words of the caller hold a pending
 * confirmation while they are worked out. When no answer has come for so long that the call reads the
 * question again by itself, that reading ends the hold, as every reading does. The flow may still
 * answer those words, and when its answer is a question back, a 1 is likely meant for that question:
 * the session has the confirmation held again as it takes the line. A 1 then sends nothing, and the
 * question of the confirmation is asked again; only a 1 after that reading sends the request.
 *
 * And a question back that is said again after a platform error. The speech queue then queues the
 * line sent last again. When the caller has pressed or said something since the question back, what
 * that brought is said after the copy, so the question back is not the last thing the caller hears.
 */

const ASKED_BACK = 'Do you mean tea?';
const WORDS = 'how many packets are there';

/** The tracker of the call in the test, when it is the one that reports what the test says. */
let scripted: ScriptedPlaybackTracker | null = null;
beforeEach(() => {
  scripted = null;
});
const scriptedTracker: Track = () => (scripted = createScriptedPlaybackTracker());

/** The trackers with which a call can know that a line was heard to its end. */
const KINDS: readonly { readonly name: string; readonly track: Track }[] = [
  { name: 'the event tracker', track: eventTracker },
  { name: 'a tracker that reports what the test says', track: scriptedTracker },
];

/** Where the reading of the silence is as the flow asks back. */
const WHEN = ['still waits to be sent', 'is being said', 'was heard to its end'] as const;
type When = (typeof WHEN)[number];

interface Call {
  readonly h: CallHarness;
  /** The words that the flow was handed, oldest first: it answers none of them by itself. */
  readonly handed: SpeechTurn[];
}

/** What the flow was told but the reports that the caller is active. */
const told = (h: CallHarness): string[] => h.told.filter((what) => what !== 'caller active');

/** The reading in flight is reported as heard to its end, where the test reports it. */
function finishReading(h: CallHarness): void {
  const reading = h.session.gate.pending()?.utteranceId ?? null;
  if (reading !== null) scripted?.finish(reading);
}

/** These lines, which the call has sent, are played to their end, and the guard window passes. */
function playedOut(h: CallHarness, ...texts: readonly string[]): void {
  h.scheduler.advanceBy(300);
  h.hear(SPEECH_ON);
  h.scheduler.advanceBy(1_000);
  h.hear(...texts.flatMap((text) => sentencesOf(text)).map(piece), SPEECH_OFF);
  finishReading(h);
  h.scheduler.advanceBy(GUARD_MS);
}

/**
 * The caller says this, beginning so long from now, as the platform reports it. Left to itself, late
 * and slowly enough for it to be known that the caller began after everything before.
 */
function says(h: CallHarness, words: string, afterMs = WELL_AFTER_MS): void {
  h.scheduler.advanceBy(afterMs);
  h.hear(CALLER_ON);
  h.scheduler.advanceBy(spokenForMs(words));
  h.hear(CALLER_OFF, prompt(words));
}

/**
 * The question is heard to its end, and the caller then says words that the flow is handed and does
 * not answer.
 */
function spoke(track: Track): Call {
  const h = harness(track);
  const handed: SpeechTurn[] = [];
  h.onSpeech = (turn) => void handed.push(turn);
  h.reading();
  h.hear(piece(LAST_PIECE), SPEECH_OFF);
  finishReading(h);
  h.scheduler.advanceBy(GUARD_MS);
  expect(pending(h)?.state).toBe('armed');
  says(h, WORDS);
  expect(told(h)).toEqual(['speech']);
  expect(handed).toHaveLength(1);
  return { h, handed };
}

/**
 * No answer comes for as long as one is waited for, and the call then reads the question again by
 * itself. `meanwhile` runs in that same moment, before the reading is sent.
 */
function readAgainInSilence(h: CallHarness, meanwhile?: () => void): void {
  h.scheduler.advanceBy(ANSWER_AWAITED_MS - 1);
  expect(h.fresh(), 'nothing is said while the answer is waited for').toEqual([]);
  if (meanwhile !== undefined) h.scheduler.schedule(1, meanwhile);
  h.scheduler.advanceBy(1);
}

/** The flow answers the words that it was handed first, with a question back. */
function askBack({ h, handed }: Call): void {
  const [first] = handed;
  const ran = first?.turn.act(() => {
    h.session.speech.say({ priority: 'answer', render: () => ASKED_BACK, asksBack: true });
  });
  expect(ran, 'those words are still the last that the caller said').toBe(true);
}

/**
 * The flow asks back only once the silence had the question read again. At the end the caller has
 * heard that reading and the question back to their ends, and the guard window has passed.
 *
 * What every test below starts from is shown on a second call that came the same way: the
 * confirmation is held, so a 1 sends nothing.
 */
function askedBackLate(track: Track, when: When): Call {
  const twin = bring(track, when).h;
  twin.hear(keyPress('1'));
  expect(told(twin), 'the confirmation is held').toEqual(['speech', 'key held']);
  return bring(track, when);
}

function bring(track: Track, when: When): Call {
  const call = spoke(track);
  const { h } = call;
  if (when === 'still waits to be sent') {
    readAgainInSilence(h, () => {
      expect(pending(h)).toMatchObject({ state: 'reading', reading: true });
      expect(h.fresh(), 'the reading is not sent yet').toEqual([]);
      askBack(call);
    });
    h.send();
    expect(h.fresh()).toEqual([READBACK, ASKED_BACK]);
    playedOut(h, READBACK, ASKED_BACK);
  } else if (when === 'is being said') {
    readAgainInSilence(h);
    expect(h.fresh()).toEqual([READBACK]);
    h.scheduler.advanceBy(300);
    h.hear(SPEECH_ON);
    h.scheduler.advanceBy(1_000);
    h.hear(piece(FIRST_PIECE));
    askBack(call);
    h.send();
    expect(h.fresh()).toEqual([ASKED_BACK]);
    h.scheduler.advanceBy(400);
    h.hear(piece(LAST_PIECE), ...sentencesOf(ASKED_BACK).map(piece), SPEECH_OFF);
    finishReading(h);
    h.scheduler.advanceBy(GUARD_MS);
  } else {
    readAgainInSilence(h);
    expect(h.fresh()).toEqual([READBACK]);
    playedOut(h, READBACK);
    expect(pending(h)?.state).toBe('armed');
    askBack(call);
    h.send();
    expect(h.fresh()).toEqual([ASKED_BACK]);
    playedOut(h, ASKED_BACK);
  }
  expect(pending(h)?.state, 'the question was heard to its end').toBe('armed');
  expect(told(h), 'and nothing has come of it yet').toEqual(['speech']);
  return call;
}

/**
 * The caller has just pressed a 1 that did not count, and what was said before it has been heard. The
 * question is asked again: a second press before that is sent changes nothing, and once it was heard
 * to its end one 1 sends the request, once.
 */
function sendsOnlyAfterTheNewReading(h: CallHarness): void {
  const before = told(h);
  expect(before.at(-1)).toBe('key held');
  expect(pending(h)).toMatchObject({ state: 'reading', reading: true });
  const asked = h.session.gate.pending();
  h.hear(keyPress('1'));
  expect(h.session.gate.pending(), 'a second press at once').toEqual(asked);
  h.send();
  expect(h.fresh()).toEqual([NOT_COUNTED, READBACK]);
  playedOut(h, NOT_COUNTED, READBACK);
  expect(told(h), 'nothing is sent before that').toEqual([...before, 'key discarded']);
  h.hear(keyPress('1'), keyPress('1'));
  expect(told(h)).toEqual([...before, 'key discarded', 'consented', 'key consented', 'key']);
  expect(pending(h)).toBeNull();
}

describe.each(KINDS)('[T06] a question back that comes late, on a call with $name', ({ track }) => {
  it.each(WHEN)(
    '[T06] asked back as that reading %s: a 1 sends nothing and has the question asked again, and only a 1 after that reading sends the request, once',
    (when) => {
      // Without a question back, a 1 after the reading of the silence sends the request.
      const plain = spoke(track).h;
      readAgainInSilence(plain);
      expect(plain.fresh()).toEqual([READBACK]);
      playedOut(plain, READBACK);
      plain.hear(keyPress('1'));
      expect(told(plain), 'no question back').toEqual(['speech', 'consented', 'key consented']);

      const { h } = askedBackLate(track, when);
      h.hear(keyPress('1'));
      expect(told(h)).toEqual(['speech', 'key held']);
      sendsOnlyAfterTheNewReading(h);
    },
  );

  it.each(WHEN)(
    '[T06] asked back as that reading %s: a yes goes to the flow as the answer to its question, and sends nothing',
    (when) => {
      const { h, handed } = askedBackLate(track, when);
      says(h, 'yes');
      expect(told(h)).toEqual(['speech', 'speech']);
      expect(handed.map((turn) => turn.text)).toEqual([WORDS, 'yes']);
      expect(pending(h)?.state).toBe('armed');
      h.scheduler.advanceBy(60_000);
      expect(h.told).not.toContain('consented');
    },
  );

  it.each(WHEN)(
    '[T06] asked back as that reading %s: a 7 has the question read again, and the first 1 after that reading sends the request',
    (when) => {
      const { h } = askedBackLate(track, when);
      h.hear(keyPress('7'));
      expect(told(h)).toEqual(['speech', 'key repeating']);
      h.send();
      expect(h.fresh()).toEqual([READBACK]);
      playedOut(h, READBACK);
      h.hear(keyPress('1'));
      expect(told(h)).toEqual(['speech', 'key repeating', 'consented', 'key consented']);
    },
  );

  it('[T06] a key that reads nothing does not end the wait, and neither does time', () => {
    const { h } = askedBackLate(track, 'was heard to its end');
    h.hear(keyPress('3'));
    h.scheduler.advanceBy(4_000);
    h.hear(keyPress('1'));
    expect(told(h)).toEqual(['speech', 'key ignored', 'key held']);
  });

  it('[T06] a yes that may have begun before the question back was sent is the gate’s, and does not count while the confirmation is held', () => {
    const call = spoke(track);
    const { h } = call;
    readAgainInSilence(h);
    expect(h.fresh()).toEqual([READBACK]);
    playedOut(h, READBACK);
    h.scheduler.advanceBy(1_000);
    h.hear(CALLER_ON);
    h.scheduler.advanceBy(400);
    askBack(call);
    h.send();
    expect(h.fresh()).toEqual([ASKED_BACK]);
    h.scheduler.advanceBy(400);
    h.hear(CALLER_OFF, prompt('yes'));
    expect(told(h)).toEqual(['speech', 'answer held']);
    h.send();
    expect(h.fresh()).toEqual([NOT_COUNTED, READBACK]);
  });

  it('[T06] a question back about words whose own hold still stands adds no other: the flow ends that hold when it has worked the words out, and only a question back after that holds again', () => {
    const call = spoke(track);
    const { h, handed } = call;
    askBack(call);
    h.send();
    expect(h.fresh()).toEqual([ASKED_BACK]);
    playedOut(h, ASKED_BACK);
    const [first] = handed;
    if (first !== undefined) h.session.gate.understood(first.turn, 'asked');
    h.send();
    expect(h.fresh(), 'the one reading that those words can ask for').toEqual([READBACK]);
    playedOut(h, READBACK);

    askBack(call);
    h.send();
    expect(h.fresh()).toEqual([ASKED_BACK]);
    playedOut(h, ASKED_BACK);
    h.hear(keyPress('1'));
    expect(told(h)).toEqual(['speech', 'key held']);
    sendsOnlyAfterTheNewReading(h);
  });

  it('[T06] the hold that came back ends when the flow reports those words as worked out, and nothing is read for that', () => {
    const call = askedBackLate(track, 'was heard to its end');
    const { h, handed } = call;
    const [first] = handed;
    if (first !== undefined) h.session.gate.understood(first.turn, 'asked');
    h.send();
    expect(h.fresh()).toEqual([]);
    h.hear(keyPress('1'));
    expect(told(h)).toEqual(['speech', 'consented', 'key consented']);
  });

  it('[T06] a line that is not marked as a question back holds nothing, whatever it says', () => {
    const call = spoke(track);
    const { h, handed } = call;
    readAgainInSilence(h);
    expect(h.fresh()).toEqual([READBACK]);
    playedOut(h, READBACK);
    for (const mark of [undefined, false, 'true', 1, {}, null]) {
      handed[0]?.turn.act(() => {
        h.session.speech.say({
          priority: 'answer',
          render: () => ASKED_BACK,
          asksBack: mark as never,
        });
      });
    }
    h.send();
    expect(h.fresh()).toHaveLength(6);
    h.hear(keyPress('1'));
    expect(told(h), 'no question back was asked').toEqual(['speech', 'consented', 'key consented']);

    // The same line with the mark holds it.
    const marked = askedBackLate(track, 'was heard to its end').h;
    marked.hear(keyPress('1'));
    expect(told(marked)).toEqual(['speech', 'key held']);
  });
});

describe.each(KINDS)(
  '[T06] a question back that is said again after a platform error, on a call with $name',
  ({ track }) => {
    /**
     * The question was heard to its end, the caller said something, and the flow has asked back at
     * once: the question back was sent, and the words hold the confirmation.
     */
    function askedBack(): Call {
      const call = spoke(track);
      askBack(call);
      call.h.send();
      expect(call.h.fresh()).toEqual([ASKED_BACK]);
      return call;
    }

    /**
     * Whether the tracker of the call no longer knows, after a platform error, that a line sent
     * before it was heard to its end. The event tracker does not: a 1 for a readback heard before
     * the error then has it read again first.
     */
    const doubts = track === eventTracker;

    /** The platform reports an error now, and what waits is sent. */
    function errorComes(h: CallHarness): string[] {
      h.hear(PLATFORM_ERROR);
      h.send();
      return h.fresh();
    }

    it('[T06] after a 7: the question back again, and then the reading; a 1 before that reading was heard does not count, and the first 1 after it sends the request', () => {
      // With nothing else waiting the question back is said again and is the last line, as before,
      // and the words still hold the confirmation.
      const alone = askedBack().h;
      expect(errorComes(alone)).toEqual([ASKED_BACK]);
      expect(alone.session.speech.askedBackLast?.()).toBe(true);
      alone.hear(keyPress('1'));
      expect(told(alone)).toEqual(['speech', doubts ? 'key reprompted' : 'key held']);

      /** The caller presses 7, and the error comes before the reading for it is sent. */
      const sevenThenError = (): CallHarness => {
        const { h } = askedBack();
        h.hear(keyPress('7'));
        expect(told(h)).toEqual(['speech', 'key repeating']);
        expect(errorComes(h), 'the question back first, and the reading last').toEqual([
          ASKED_BACK,
          READBACK,
        ]);
        expect(h.session.speech.askedBackLast?.(), 'the reading is the last line').toBe(false);
        expect(pending(h)).toMatchObject({ state: 'reading', reading: true });
        return h;
      };

      // Both are heard to their ends: the first 1 after that sends the request.
      const heard = sevenThenError();
      playedOut(heard, ASKED_BACK, READBACK);
      expect(pending(heard)?.state).toBe('armed');
      heard.hear(keyPress('1'));
      expect(told(heard)).toEqual(['speech', 'key repeating', 'consented', 'key consented']);

      // A 1 while the question back is said again, and one while the reading is said, send nothing.
      for (const during of ['the question back', 'the reading'] as const) {
        const h = sevenThenError();
        h.scheduler.advanceBy(300);
        h.hear(SPEECH_ON);
        h.scheduler.advanceBy(600);
        if (during === 'the reading') {
          h.hear(...sentencesOf(ASKED_BACK).map(piece), piece(FIRST_PIECE));
        }
        h.hear(keyPress('1'));
        // The key is dropped, or, where the tracker is no longer sure of what was heard before the
        // error, it has the question read once more.
        expect(told(h), during).toEqual([
          'speech',
          'key repeating',
          doubts ? 'key reprompted' : 'key discarded',
        ]);
        expect(pending(h)?.state, during).toBe('reading');
        h.send();
        const more = h.fresh();
        expect(more, during).toEqual(doubts ? [UNCERTAIN, READBACK] : []);

        // The reading that is now the last is heard to its end: the first 1 after that sends the
        // request.
        if (doubts) {
          // The key has cut the speech off, and what it brought is said by itself.
          h.hear(SPEECH_OFF, INTERRUPT);
          playedOut(h, ...more);
        } else {
          const rest = during === 'the reading' ? [LAST_PIECE] : [ASKED_BACK, READBACK];
          h.scheduler.advanceBy(400);
          h.hear(...rest.flatMap((text) => sentencesOf(text)).map(piece), SPEECH_OFF);
          finishReading(h);
          h.scheduler.advanceBy(GUARD_MS);
        }
        expect(pending(h)?.state, during).toBe('armed');
        h.hear(keyPress('1'));
        expect(told(h).slice(3), during).toEqual(['consented', 'key consented']);
      }
    });

    it('[T06] after a 1 that did not count: the question back again, then the gate’s line and the reading; a second press before they were heard sends nothing, and the first 1 after that reading sends the request', () => {
      const { h } = askedBack();
      h.hear(keyPress('1'));
      expect(told(h)).toEqual(['speech', 'key held']);
      expect(errorComes(h), 'the error comes before the gate’s lines are sent').toEqual([
        ASKED_BACK,
        NOT_COUNTED,
        READBACK,
      ]);
      expect(h.session.speech.askedBackLast?.(), 'the reading is the last line').toBe(false);
      expect(pending(h)).toMatchObject({ state: 'reading', reading: true });

      // The second press comes while the question back is said again.
      h.scheduler.advanceBy(300);
      h.hear(SPEECH_ON);
      h.scheduler.advanceBy(600);
      h.hear(keyPress('1'));
      h.send();
      const more = h.fresh();
      expect(told(h).slice(2)).toEqual([doubts ? 'key reprompted' : 'key discarded']);
      expect(more).toEqual(doubts ? [UNCERTAIN, READBACK] : []);
      if (doubts) {
        // The key has cut the speech off, and what it brought is said by itself.
        h.hear(SPEECH_OFF, INTERRUPT);
        playedOut(h, ...more);
      } else {
        const lines = [ASKED_BACK, NOT_COUNTED, READBACK];
        h.hear(...lines.flatMap((text) => sentencesOf(text)).map(piece), SPEECH_OFF);
        finishReading(h);
        h.scheduler.advanceBy(GUARD_MS);
      }
      expect(h.told).not.toContain('consented');
      expect(pending(h)?.state).toBe('armed');
      h.hear(keyPress('1'));
      expect(told(h).slice(3)).toEqual(['consented', 'key consented']);
    });

    it('[T06] after a yes that did not count: the question back again, then the gate’s line and the reading; a yes after that reading is an answer to it, and counts', () => {
      const call = spoke(track);
      const { h } = call;
      h.scheduler.advanceBy(1_000);
      h.hear(CALLER_ON);
      h.scheduler.advanceBy(400);
      askBack(call);
      h.send();
      expect(h.fresh()).toEqual([ASKED_BACK]);
      h.scheduler.advanceBy(400);
      h.hear(CALLER_OFF, prompt('yes'));
      expect(told(h)).toEqual(['speech', 'answer held']);
      expect(errorComes(h), 'the error comes before the gate’s lines are sent').toEqual([
        ASKED_BACK,
        NOT_COUNTED,
        READBACK,
      ]);
      expect(h.session.speech.askedBackLast?.(), 'the reading is the last line').toBe(false);
      playedOut(h, ASKED_BACK, NOT_COUNTED, READBACK);
      says(h, 'yes');
      expect(told(h)).toEqual(['speech', 'answer held', 'consented', 'answer consented']);
    });

    it.each(['before', 'after'] as const)(
      '[T06] a 7 that cuts the question back off as it plays, with the error %s the platform reports the cut: the reading is the last line, and the first 1 after it sends the request',
      (error) => {
        const { h } = askedBack();
        h.scheduler.advanceBy(300);
        h.hear(SPEECH_ON);
        h.scheduler.advanceBy(500);
        const cut = [SPEECH_OFF, piece('Do you'), INTERRUPT];
        h.hear(keyPress('7'));
        if (error === 'before') h.hear(PLATFORM_ERROR, ...cut);
        else h.hear(...cut, PLATFORM_ERROR);
        expect(told(h)).toEqual(['speech', 'key repeating']);
        h.send();
        const lines = h.fresh();
        // A tracker that knows from the platform that the question back was cut off does not have
        // it said again. Any other has, and then first.
        const knownCutOff = doubts && error === 'after';
        expect(lines).toEqual(knownCutOff ? [READBACK] : [ASKED_BACK, READBACK]);
        expect(h.session.speech.askedBackLast?.()).toBe(false);

        playedOut(h, ...lines);
        expect(pending(h)?.state).toBe('armed');
        h.hear(keyPress('1'));
        expect(told(h)).toEqual(['speech', 'key repeating', 'consented', 'key consented']);
      },
    );

    it('[T06] a yes said once both were sent is judged by the line said last, the reading: it is the gate’s, and before that reading was heard it does not count', () => {
      const { h } = askedBack();
      h.hear(keyPress('7'));
      expect(errorComes(h)).toEqual([ASKED_BACK, READBACK]);
      says(h, 'yes', 300);
      expect(told(h), 'no answer to the question back').toEqual([
        'speech',
        'key repeating',
        doubts ? 'answer uncertain' : 'answer not-armed',
      ]);
      expect(h.told).not.toContain('consented');
    });
  },
);
