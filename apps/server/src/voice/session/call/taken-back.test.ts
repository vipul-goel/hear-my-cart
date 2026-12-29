import { describe, expect, it } from 'vitest';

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
  type Wire,
} from '../playback/test-support.js';
import { REPLAY_HOLD_LIMIT_MS } from '../types.js';
import {
  GUARD_MS,
  LAST_PIECE,
  LOST,
  NOT_COUNTED,
  QUIET_MS,
  READBACK,
  TRACKERS,
  UNCERTAIN,
  UNDISTURBED,
  eventTracker,
  harness,
  later,
  pending,
  type CallHarness,
} from './test-support.js';

/*
 * What follows the end of a readback, with the event tracker and the real session, speech queue and
 * gate (docs/FEATURES.md, F08; docs/TEST_PLAN.md, T06). When a message then puts that end in doubt
 * before the guard window has passed, the gate does not arm on that reading any more: only a later
 * one, heard to its end, can be confirmed. When it comes once the gate has armed, nothing is said
 * until a key comes; a 1 then sends nothing, and again only a later reading can be confirmed.
 */

/** A readback that has just been reported as played to its end. */
function heard(): CallHarness {
  const h = harness(eventTracker);
  h.reading();
  h.hear(piece(LAST_PIECE), SPEECH_OFF);
  expect(pending(h)).toEqual(UNDISTURBED);
  return h;
}

/** The same, once the guard window has passed as well: the gate has armed. */
function armed(): CallHarness {
  const h = heard();
  h.scheduler.advanceBy(GUARD_MS);
  expect(pending(h)).toEqual({ ...UNDISTURBED, state: 'armed' });
  return h;
}

/** These texts are played to their end, and from the end of the guard window on, a 1 consents. */
function expectFreshOneConsents(h: CallHarness, ...texts: readonly string[]): void {
  later(h, [270, SPEECH_ON]);
  for (const sentence of texts.flatMap(sentencesOf)) later(h, [1_400, piece(sentence)]);
  h.hear(SPEECH_OFF);
  h.scheduler.advanceBy(GUARD_MS - 1);
  expect(pending(h)?.state).toBe('reading');
  expect(h.told).not.toContain('consented');
  h.scheduler.advanceBy(1);
  expect(pending(h)?.state).toBe('armed');
  h.hear(keyPress('1'));
  expect(h.told.slice(-2)).toEqual(['consented', 'key consented']);
}

/** The gate stays closed far beyond the end of the guard window. */
function expectStaysClosed(h: CallHarness): void {
  for (let passed = 0; passed < GUARD_MS * 4; passed += GUARD_MS / 2) {
    expect(pending(h)?.state).toBe('reading');
    h.scheduler.advanceBy(GUARD_MS / 2);
  }
  expect(pending(h)?.state).toBe('reading');
}

interface Doubtful {
  readonly name: string;
  readonly arrives: (h: CallHarness) => void;
}

const hearing =
  (...wires: readonly Wire[]) =>
  (h: CallHarness): void => {
    h.hear(...wires);
  };

/** What leaves doubt about the end of the readback, and says nothing about the readback itself. */
const DOUBTFUL: readonly Doubtful[] = [
  { name: 'the closing event again', arrives: hearing(SPEECH_OFF) },
  { name: 'the last piece again', arrives: hearing(piece(LAST_PIECE)) },
  { name: 'an opening event with nothing to play', arrives: hearing(SPEECH_ON) },
  {
    name: 'a speaking event with another value',
    arrives: hearing({ ...SPEECH_OFF, value: 'stopped' }),
  },
  { name: 'a speaking event with one more field', arrives: hearing({ ...SPEECH_OFF, at: 1 }) },
  { name: 'a played piece with no text', arrives: hearing({ ...piece(''), value: null }) },
  {
    name: 'an info message with an unknown name',
    arrives: hearing({ type: 'info', name: 'somethingElse', value: 'on' }),
  },
  { name: 'a message of an unknown type', arrives: hearing({ type: 'playback', value: 1 }) },
  {
    name: 'a message whose reading throws',
    arrives: ({ session }) => {
      session.onMessage({
        get type(): never {
          throw new Error('cannot be read');
        },
      });
    },
  },
];

/** A line sent after the readback opens in its order, and its first piece is played. */
function laterLineOpens(h: CallHarness): void {
  h.say('answer', 'An answer. It has two sentences.');
  h.send();
  later(h, [253, SPEECH_ON], [900, piece('An answer.')]);
}

/** That line is played to its end. */
function laterLinePlays(h: CallHarness): void {
  laterLineOpens(h);
  later(h, [900, piece('It has two sentences.')], [1, SPEECH_OFF]);
}

/** What comes after the readback in an ordinary call, and leaves no doubt about its end. */
const STANDING: readonly Doubtful[] = [
  { name: 'the caller’s voice, begun and ended,', arrives: hearing(CALLER_ON, CALLER_OFF) },
  { name: 'a sentence the caller has not ended', arrives: hearing(prompt('what is', false)) },
  { name: 'a key that is no answer', arrives: hearing(keyPress('3')) },
  { name: 'a later line that begins to play', arrives: laterLineOpens },
  { name: 'a later line played to its end', arrives: laterLinePlays },
  {
    name: 'a later line whose own end is put in doubt',
    arrives: (h) => {
      laterLinePlays(h);
      h.hear(SPEECH_OFF);
    },
  },
  {
    name: 'an unknown message while a later line plays',
    arrives: (h) => {
      laterLineOpens(h);
      h.hear({ type: 'playback', value: 1 });
    },
  },
];

/** Milliseconds after the end of the readback: at once, and until the guard window is over. */
const MOMENTS = [0, 1, GUARD_MS - 1];

describe('[T06] call session: the end of a readback put in doubt within the guard window', () => {
  it.each(DOUBTFUL.flatMap((doubtful) => MOMENTS.map((ms) => ({ ...doubtful, ms }))))(
    '[T06] $name, $ms ms after it: the gate never arms on that reading, the next 1 sends nothing and has it read again, and a fresh 1 after the new reading consents',
    ({ arrives, ms }) => {
      const h = heard();
      h.scheduler.advanceBy(ms);
      arrives(h);
      expectStaysClosed(h);
      h.hear(keyPress('1'));
      expect(h.told).toEqual(['key reprompted']);
      h.send();
      expect(h.fresh()).toEqual([UNCERTAIN, READBACK]);
      expect(pending(h)).toEqual(UNDISTURBED);
      expectFreshOneConsents(h, UNCERTAIN, READBACK);
    },
  );

  it.each(MOMENTS)(
    '[T12][T06] a platform error, %i ms after it: the readback is read again at once, and only the new reading arms the gate',
    (ms) => {
      const h = heard();
      const first = h.session.gate.pending()?.utteranceId;
      h.scheduler.advanceBy(ms);
      h.hear(PLATFORM_ERROR);
      h.send();
      expect(h.fresh()).toEqual([READBACK]);
      expect(h.session.gate.pending()?.utteranceId).not.toBe(first);
      expect(pending(h)).toEqual(UNDISTURBED);
      expectStaysClosed(h);
      expect(h.told).toEqual([]);
      expectFreshOneConsents(h, READBACK);
    },
  );

  it('[T12][T06] a platform error after a line sent since: that line is said again, and the gate does not arm on the readback before it', () => {
    const h = heard();
    h.say('answer', 'An answer.');
    h.send();
    h.hear(PLATFORM_ERROR);
    h.send();
    expect(h.fresh()).toEqual(['An answer.', 'An answer.']);
    expectStaysClosed(h);
    h.hear(keyPress('1'));
    expect(h.told).toEqual(['key reprompted']);
  });

  it.each(MOMENTS)(
    '[T06] an interrupt, %i ms after it: that reading is lost, and is read again once the caller has had time to finish',
    (ms) => {
      const h = heard();
      h.scheduler.advanceBy(ms);
      h.hear(INTERRUPT);
      expect(pending(h)).toEqual(LOST);
      expectStaysClosed(h);
      h.hear(keyPress('1'));
      expect(h.told).toEqual(['caller active', 'key discarded']);
      expect(h.fresh()).toEqual([]);
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - GUARD_MS * 4);
      expect(h.fresh()).toEqual([READBACK]);
      expectFreshOneConsents(h, READBACK);
    },
  );
});

describe('[T06] call session: the end of a readback that stands', () => {
  it.each([1, 253, GUARD_MS - 1])(
    '[T06] a line sent right after it that begins to play %i ms later does not close the gate: it arms on time, and a 1 over that line consents',
    (ms) => {
      const h = heard();
      h.say('answer', 'An answer. It has two sentences.');
      h.send();
      h.scheduler.advanceBy(ms);
      h.hear(SPEECH_ON);
      h.scheduler.advanceBy(GUARD_MS - ms - 1);
      expect(pending(h)?.state).toBe('reading');
      h.scheduler.advanceBy(1);
      expect(pending(h)?.state).toBe('armed');
      h.hear(piece('An answer.'), keyPress('1'));
      expect(h.told).toEqual(['consented', 'key consented']);
    },
  );

  it('[T06] a key and the events about the caller’s speech in the guard window: that key does not count, the gate arms on time, and the next 1 consents', () => {
    const h = heard();
    later(h, [1, CALLER_ON], [50, keyPress('1')], [50, CALLER_OFF]);
    expect(h.told).toEqual(['caller active', 'key discarded', 'caller active']);
    h.scheduler.advanceBy(GUARD_MS - 102);
    expect(pending(h)?.state).toBe('reading');
    h.scheduler.advanceBy(1);
    expect(pending(h)?.state).toBe('armed');
    h.hear(keyPress('1'));
    expect(h.told.slice(3)).toEqual(['consented', 'key consented']);
  });

  it.each(STANDING)(
    '[T06] $name once the gate has armed takes nothing back: it stays armed, and the next 1 consents once',
    ({ arrives }) => {
      const h = armed();
      arrives(h);
      h.scheduler.advanceBy(GUARD_MS);
      expect(pending(h)).toEqual({ ...UNDISTURBED, state: 'armed' });
      h.hear(keyPress('1'));
      expect(h.told.slice(-2)).toEqual(['consented', 'key consented']);
      expect(h.told.filter((step) => step === 'consented')).toHaveLength(1);
      h.send();
      const said = h.fresh();
      expect(said).not.toContain(UNCERTAIN);
      expect(said).not.toContain(READBACK);
    },
  );

  it('[T06] a whole sentence of the caller once the gate has armed takes nothing back: a 1 before its words are worked out is held and has the question read again, and only a 1 after that reading consents', () => {
    const h = armed();
    h.hear(CALLER_ON, prompt('what is', false), CALLER_OFF, prompt('what is the total'));
    h.scheduler.advanceBy(GUARD_MS);
    expect(pending(h)).toEqual({ ...UNDISTURBED, state: 'armed' });
    h.hear(keyPress('1'));
    expect(h.told.at(-1)).toBe('key held');
    h.hear(keyPress('1'));
    expect(h.told.at(-1), 'before anything was sent for it').toBe('key discarded');
    h.send();
    expect(h.fresh()).toEqual([NOT_COUNTED, READBACK]);
    expect(h.told).not.toContain('consented');
    expect(pending(h)).toEqual(UNDISTURBED);
    expectFreshOneConsents(h, NOT_COUNTED, READBACK);
    h.send();
    expect(h.fresh()).toEqual([]);
  });
});

describe('[T06] call session: the end of a readback put in doubt once the gate has armed', () => {
  it.each([
    ...DOUBTFUL,
    { name: 'a platform error', arrives: hearing(PLATFORM_ERROR) },
    { name: 'an interrupt', arrives: hearing(INTERRUPT) },
  ])(
    '[T06] $name once the guard window is over: nothing is said until a key comes, the 1 then sends nothing and has the readback read again, and a fresh 1 after the new reading consents once',
    ({ arrives }) => {
      const h = armed();
      arrives(h);
      h.scheduler.advanceBy(GUARD_MS);
      expect(pending(h)).toEqual({ ...UNDISTURBED, state: 'armed' });
      expect(h.fresh()).toEqual([]);
      const first = h.session.gate.pending()?.utteranceId;
      h.hear(keyPress('1'));
      expect(h.told.at(-1)).toBe('key reprompted');
      expect(h.told).not.toContain('consented');
      expect(pending(h)).toEqual(UNDISTURBED);
      expect(h.session.gate.pending()?.utteranceId).not.toBe(first);
      h.send();
      expect(h.fresh()).toEqual([UNCERTAIN, READBACK]);
      expectStaysClosed(h);
      expectFreshOneConsents(h, UNCERTAIN, READBACK);
      h.hear(keyPress('1'));
      expect(h.told.at(-1), 'one more 1 is no longer the gate’s').toBe('key');
      expect(h.told.filter((step) => step === 'consented')).toHaveLength(1);
    },
  );
});

describe('[T12][F06] call session: another line whose end is put in doubt', () => {
  it.each(TRACKERS)(
    '[T12][F06] with $name: a line heard to its end is said again after a platform error, once; so is an outcome after an interrupt that cut nothing off',
    ({ track }) => {
      const h = harness(track);
      h.say('answer', 'An answer.');
      h.send();
      later(h, [270, SPEECH_ON], [900, piece('An answer.')], [1, SPEECH_OFF]);
      expect(h.fresh()).toEqual(['An answer.']);
      h.scheduler.advanceBy(5_000);
      h.hear(PLATFORM_ERROR);
      h.send();
      expect(h.fresh()).toEqual(['An answer.']);
      h.hear(PLATFORM_ERROR);
      h.send();
      expect(h.fresh()).toEqual([]);

      h.say('outcome', 'Your request was sent.');
      h.send();
      expect(h.fresh()).toEqual(['Your request was sent.']);
      later(h, [270, SPEECH_ON], [900, piece('An answer. Your request was sent.')]);
      h.hear(SPEECH_OFF, INTERRUPT);
      h.scheduler.advanceBy(QUIET_MS);
      expect(h.fresh()).toEqual(['Your request was sent.']);
    },
  );
});
