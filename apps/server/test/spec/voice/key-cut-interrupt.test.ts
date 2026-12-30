import { describe, expect, it } from 'vitest';

import type { PlaybackTracker, UtteranceId } from '../../../src/voice/session/index.js';
import type { DtmfKey } from '../../../src/voice/twilio/types.js';
import {
  GUARD_MS,
  HOLD_WAIT_MS,
  PHONE_TRACKERS,
  UNCERTAIN_LINE,
  arrive,
  callSpeaks,
  cutOff,
  draftRequest,
  keyFrame,
  pendingOf,
  phoneHarness,
  piecePlayed,
  playOut,
  press,
  readbackInFlight,
  receive,
  settle,
  startPlaying,
  wordsFrame,
  type Harness,
  type PhoneTracker,
  type WireFrame,
} from './consent-harness.js';

/*
 * A key that cuts the call's speech off is reported at once, and the `interrupt` for that speech a
 * few milliseconds after it, as live calls have shown. What the call says to the key has often been
 * sent by then. That `interrupt` is about the old speech: the new speech is neither lost nor said
 * twice for it. Any other `interrupt`, and any the messages leave in doubt, counts against the
 * speech that was sent, as it always has. The speaking events say `on` and `off`, as on every live call
 * whose log tells their values.
 */

type Call = Harness<PlaybackTracker>;

const MENU = 'This is a made-up menu. It goes on for a while.';
const PART = 'It goes';
const READBACK = 'Made-up readback, two packets to one. Press 1 now.';
const REPLY = 'That is a made-up reply.';
const OUTCOME = 'A made-up outcome came. The bill shows it.';
const OTHER_OUTCOME = 'Another made-up outcome.';

/** Long enough for everything that waits to be said again. */
const LONG_MS = HOLD_WAIT_MS * 4;

const sayAnswer = (h: Call, text: string): UtteranceId =>
  h.session.speech.say({ priority: 'answer', render: () => text });
const sayOutcome = (h: Call, text: string): UtteranceId =>
  h.session.speech.say({ priority: 'outcome', render: () => text });
const readBack = (h: Call): void => {
  h.session.gate.begin(draftRequest(h.scheduler, { readback: READBACK }));
};

/** What the call does with a key that reaches it. */
type Answer = (h: Call) => void;

function open(tracker: PhoneTracker, answer: Answer): Call {
  const h = phoneHarness(tracker);
  h.flow.onKey = () => {
    answer(h);
  };
  h.session.start();
  settle(h);
  return h;
}

/** The call says a line, and its first sentence is reported as played. The line goes on. */
function playing(h: Call, line = MENU, state: unknown = 'on'): void {
  sayAnswer(h, line);
  settle(h);
  expect(h.port.count(line)).toBe(1);
  if (state === 'on') startPlaying(h, 1, line);
  else {
    h.scheduler.advanceBy(270);
    receive(h, callSpeaks(state));
  }
}

const STOPPED: readonly WireFrame[] = [callSpeaks('off'), piecePlayed(PART)];
const CUT: readonly WireFrame[] = [...STOPPED, cutOff(`This is a made-up menu. ${PART}`)];

/** Hands over the messages of a cut-off, one millisecond apart. */
function follow(h: Call, frames: readonly WireFrame[], gapMs = 1): void {
  for (const frame of frames) {
    h.scheduler.advanceBy(gapMs);
    receive(h, frame);
  }
}

/** A key cuts the speech off. The call answers it after so many of the messages that follow. */
function cutWithKey(h: Call, key: DtmfKey, answeredAfter: number): void {
  arrive(h, keyFrame(key));
  for (const [index, frame] of CUT.entries()) {
    if (index === answeredAfter) settle(h);
    arrive(h, frame);
    if (index >= answeredAfter) h.scheduler.advanceBy(1);
  }
  settle(h);
}

/** The readback in flight is the one given, and it is never read a second time. */
function expectKept(h: Call, reading: UtteranceId): void {
  expect(pendingOf(h)).toMatchObject({ utteranceId: reading, interruptions: 0, state: 'reading' });
  const before = h.port.messages.length;
  h.scheduler.advanceBy(LONG_MS);
  expect(h.port.texts(before), 'nothing is read again').toEqual([]);
  expect(pendingOf(h)).toMatchObject({ utteranceId: reading, interruptions: 0 });
  expect(h.flow.consents).toEqual([]);
}

/** The readback was lost: it counts as interrupted, and it is read once more after the wait. */
function expectLost(h: Call): void {
  expect(pendingOf(h)).toMatchObject({ utteranceId: null, interruptions: 1, state: 'reading' });
  const before = h.port.messages.length;
  h.scheduler.advanceBy(HOLD_WAIT_MS);
  expect(h.port.texts(before)).toEqual([READBACK]);
  expect(pendingOf(h).interruptions).toBe(1);
  expect(h.flow.consents).toEqual([]);
}

describe.each(PHONE_TRACKERS)('[T06] the interrupt after a key, with the %s tracker', (tracker) => {
  const answered = [
    { after: 0, when: 'before the speech is reported as stopped' },
    { after: 1, when: 'after that report' },
    { after: 2, when: 'right before the interrupt' },
    { after: 3, when: 'after the interrupt' },
  ];

  it.each(answered)(
    '[T06] a readback sent $when is neither lost nor read twice (EC-CONS-01)',
    ({ after }) => {
      const h = open(tracker, readBack);
      playing(h);
      cutWithKey(h, '#', after);
      expect(h.port.count(READBACK)).toBe(1);
      expectKept(h, readbackInFlight(h));
    },
  );

  it.each(answered)(
    '[T06] a 1 over a readback, answered $when: it is read once more, not twice, and nothing is counted as interrupted (EC-CONS-01)',
    ({ after }) => {
      const h = open(tracker, readBack);
      press(h, '#');
      startPlaying(h, 1, READBACK);
      const old = readbackInFlight(h);
      const before = h.port.messages.length;
      cutWithKey(h, '1', after);
      expect(h.port.texts(before)).toEqual([UNCERTAIN_LINE, READBACK]);
      const reading = readbackInFlight(h);
      expect(reading).not.toBe(old);
      expectKept(h, reading);
    },
  );

  it('[T06] four keys over four readings one after another: none is counted as interrupted, and the call never says that it stopped reading', () => {
    const h = open(tracker, readBack);
    press(h, '#');
    let lines = [READBACK];
    for (let time = 0; time < 4; time += 1) {
      startPlaying(h, 1, ...lines);
      const before = h.port.messages.length;
      cutWithKey(h, '1', time % 3);
      lines = h.port.texts(before);
      expect(lines).toEqual([UNCERTAIN_LINE, READBACK]);
      expect(pendingOf(h).interruptions).toBe(0);
    }
    expect(h.port.count(READBACK)).toBe(5);
  });

  it.each([3, 5, 8, 14])(
    '[T06] an interrupt %i ms after the key, as on live calls, is about the old speech',
    (ms) => {
      const h = open(tracker, readBack);
      playing(h);
      receive(h, keyFrame('#'));
      const reading = readbackInFlight(h);
      h.scheduler.advanceBy(2);
      receive(h, ...STOPPED);
      h.scheduler.advanceBy(ms - 2);
      receive(h, ...CUT.slice(-1));
      expectKept(h, reading);
    },
  );

  it('[T06] the readback kept this way still needs a whole reading: a 1 with the event tracker sends once after it, and with the fail-closed one never', () => {
    const h = open(tracker, readBack);
    playing(h);
    cutWithKey(h, '#', 0);
    h.scheduler.advanceBy(GUARD_MS * 4);
    expect(pendingOf(h).state).toBe('reading');
    playOut(h, READBACK);
    h.scheduler.advanceBy(GUARD_MS);
    expect(pendingOf(h).state).toBe(tracker === 'event' ? 'armed' : 'reading');
    press(h, '1');
    h.scheduler.advanceBy(GUARD_MS);
    press(h, '1');
    expect(h.flow.consents).toHaveLength(tracker === 'event' ? 1 : 0);
  });

  it('[T06] the caller’s voice over the readback that was kept is one interruption of its own (EC-CONS-07)', () => {
    const h = open(tracker, readBack);
    playing(h);
    cutWithKey(h, '#', 0);
    startPlaying(h, 1, READBACK);
    follow(h, [callSpeaks('off'), piecePlayed('Press'), cutOff('Press')]);
    expectLost(h);
  });

  /* Every other interrupt counts against the readback. */

  const LOST: readonly { readonly what: string; readonly run: (h: Call) => void }[] = [
    {
      what: 'no key was pressed',
      run: (h) => {
        playing(h);
        readBack(h);
        settle(h);
        follow(h, CUT);
      },
    },
    {
      what: 'no key was pressed, and nothing had begun to play',
      run: (h) => {
        readBack(h);
        settle(h);
        follow(h, CUT.slice(-1), 190);
      },
    },
    {
      what: 'the key came in silence, before the call had said anything',
      run: (h) => {
        receive(h, keyFrame('#'));
        follow(h, CUT.slice(-1), 4);
      },
    },
    {
      what: 'the key came in silence, after speech that was played to its end',
      run: (h) => {
        sayAnswer(h, MENU);
        settle(h);
        playOut(h, MENU);
        h.scheduler.advanceBy(1);
        receive(h, keyFrame('#'));
        follow(h, CUT.slice(-1), 4);
      },
    },
    {
      what: 'the readback had already begun to play as the interrupt came',
      run: (h) => {
        playing(h);
        receive(h, keyFrame('#'));
        follow(h, [...STOPPED, callSpeaks('on'), ...CUT.slice(-1)]);
      },
    },
    {
      what: 'the readback began to play after the interrupt for the old speech, and another came',
      run: (h) => {
        playing(h);
        receive(h, keyFrame('#'));
        follow(h, [...CUT, callSpeaks('on'), ...CUT.slice(-1)]);
      },
    },
    {
      what: 'a second interrupt followed the first',
      run: (h) => {
        playing(h);
        receive(h, keyFrame('#'));
        follow(h, [...CUT, ...CUT.slice(-1)]);
      },
    },
    ...[1_000, 3_000].map((ms) => ({
      what: `the interrupt came only ${String(ms)} ms after the key`,
      run: (h: Call) => {
        playing(h);
        receive(h, keyFrame('#'));
        follow(h, STOPPED);
        h.scheduler.advanceBy(ms - STOPPED.length);
        receive(h, ...CUT.slice(-1));
      },
    })),
    ...(
      [
        ['ON', 'OFF'],
        ['true', 'false'],
        [true, false],
        [1, 0],
        [null, null],
        [undefined, undefined],
        ['on ', 'off '],
      ] as const
    ).map(([on, off]) => ({
      what: `the speaking events say ${String(on)} and ${String(off)}, in the type ${typeof on}`,
      run: (h: Call) => {
        playing(h, MENU, on);
        receive(h, keyFrame('#'));
        follow(h, [callSpeaks(off), piecePlayed(PART), ...CUT.slice(-1)]);
      },
    })),
    {
      what: 'there were no speaking events at all',
      run: (h) => {
        sayAnswer(h, MENU);
        settle(h);
        h.scheduler.advanceBy(2_000);
        receive(h, keyFrame('#'));
        follow(h, CUT.slice(-1), 5);
      },
    },
  ];
  it.each(LOST)('[T06] the readback counts as interrupted when $what (EC-CONS-07)', ({ run }) => {
    const h = open(tracker, readBack);
    run(h);
    expectLost(h);
  });

  it.each([
    { what: 'while the readback plays', behind: false },
    { what: 'while the line before it plays', behind: true },
  ])(
    '[T06] a readback sent before the key counts as interrupted, with a key pressed $what that is not the gate’s (EC-CONS-07)',
    ({ behind }) => {
      const h = open(tracker, (call) => sayAnswer(call, REPLY));
      if (behind) {
        playing(h);
        readBack(h);
        settle(h);
      } else {
        readBack(h);
        settle(h);
        startPlaying(h, 1, READBACK);
      }
      // The gate leaves this key to the call, whose reply is sent before the interrupt comes.
      receive(h, keyFrame('*'));
      expect(h.port.count(REPLY)).toBe(1);
      follow(h, CUT);
      expectLost(h);
      expect(h.port.count(REPLY)).toBe(1);
    },
  );

  /* Outcomes: what was cut off is said again, and nothing else is. */

  it.each(answered)('[F05] an outcome said $when is said once', ({ after }) => {
    const h = open(tracker, (call) => sayOutcome(call, OUTCOME));
    playing(h);
    cutWithKey(h, '5', after);
    expect(h.port.count(OUTCOME)).toBe(1);
    h.scheduler.advanceBy(LONG_MS);
    expect(h.port.count(OUTCOME)).toBe(1);
  });

  it.each(answered)(
    '[F05] an outcome that a key cut off is kept and said again, once, with the key answered $when',
    ({ after }) => {
      const h = open(tracker, (call) => sayOutcome(call, OTHER_OUTCOME));
      sayOutcome(h, OUTCOME);
      settle(h);
      startPlaying(h, 1, OUTCOME);
      cutWithKey(h, '5', after);
      h.scheduler.advanceBy(LONG_MS);
      expect(h.port.count(OUTCOME), 'the outcome from before the key').toBe(2);
      expect(h.port.count(OTHER_OUTCOME), 'the one from after it').toBe(1);
    },
  );

  it.each([
    { what: 'a key in silence', frames: CUT.slice(-1) },
    { what: 'a second interrupt', frames: [...CUT, ...CUT.slice(-1)] },
  ])('[F05] an outcome said after a key is kept and said again after $what', ({ what, frames }) => {
    const h = open(tracker, (call) => sayOutcome(call, OUTCOME));
    if (what === 'a second interrupt') playing(h);
    receive(h, keyFrame('5'));
    follow(h, frames);
    h.scheduler.advanceBy(LONG_MS);
    expect(h.port.count(OUTCOME)).toBe(2);
  });

  /* Turns, and what the call flow is told. */

  it('[T06] words that came after the key go on being worked out; without a key an interrupt drops them', () => {
    for (const byKey of [true, false]) {
      const h = open(tracker, () => undefined);
      playing(h);
      if (byKey) receive(h, keyFrame('5'));
      receive(h, wordsFrame('made-up words'));
      const turn = h.flow.speechTurns.at(-1)?.turn;
      follow(h, CUT);
      expect(turn?.isCurrent()).toBe(byKey);
    }
  });

  it('[T06] the call flow is told of an active caller for every interrupt but the one after a key', () => {
    for (const byKey of [true, false]) {
      const h = open(tracker, () => undefined);
      let active = 0;
      Object.assign(h.flow, {
        callerActive: () => {
          active += 1;
        },
      });
      playing(h);
      if (byKey) receive(h, keyFrame('5'));
      follow(h, CUT);
      expect(active).toBe(byKey ? 0 : 1);
      follow(h, CUT.slice(-1));
      expect(active, 'the next one is about something else').toBe(byKey ? 1 : 2);
    }
  });
});
