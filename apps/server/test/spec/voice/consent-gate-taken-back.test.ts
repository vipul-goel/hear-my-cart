import { describe, expect, it } from 'vitest';

import {
  PLAYBACK_ANSWERS,
  type PlaybackAnswer,
  type PlaybackTracker,
  type SentUtterance,
  type UtteranceId,
} from '../../../src/voice/session/index.js';
import type { DtmfKey } from '../../../src/voice/twilio/types.js';
import {
  GUARD_MS,
  HOLD_WAIT_MS,
  NOT_COUNTED_LINES,
  UNCERTAIN_LINE,
  buildWith,
  callSpeaks,
  callerSpeaks,
  cutOff,
  draftRequest,
  eventHarness,
  keyFrame,
  openConfirmation,
  pendingOf,
  piecePlayed,
  playOut,
  press,
  readbackInFlight,
  receive,
  sentencesOf,
  settle,
  withdrawalRequest,
  wordsFrame,
  type Harness,
  type WireFrame,
} from './consent-harness.js';

/*
 * A readback was reported as played to its end, and the consent gate armed. Then a message comes
 * that puts that end in doubt, and the playback tracker takes its answer back. From then on it is
 * not certain that the caller heard the readback, so a 1 sends and withdraws nothing: the caller is
 * told so and hears the readback again, and only a fresh 1 after that reading counts. What a caller
 * does in silence, and later lines that are played or cut off in order, put nothing in doubt.
 *
 * The order of the events is that of live calls, and so are the `on` and `off` of the speaking events
 * and a piece played, with its text, as a sentence ends. Every text is made up.
 */

type Call = Harness<PlaybackTracker>;
type Kind = 'draft' | 'withdrawal';

const WORDS: Readonly<Record<Kind, string>> = {
  draft: 'Made-up readback, two packets to one. Ask the cashier for this? Press 1 now.',
  withdrawal: 'Made-up offer, the request is still open. Press 1 now to withdraw it.',
};
const LINE = 'This made-up line comes later. It has two sentences.';

/** How long after the gate has armed something happens, in milliseconds. */
const MOMENTS = [0, 1_000, 20_000] as const;

interface Armed {
  readonly h: Call;
  /** The reading that armed the gate. */
  readonly reading: UtteranceId;
  /** Its words. */
  readonly words: string;
  readonly expiresAt: number;
}

function openOn(h: Call, kind: Kind): Armed {
  const words = WORDS[kind];
  const { expiresAt } = openConfirmation(h, (clock) =>
    kind === 'draft'
      ? draftRequest(clock, { readback: words })
      : withdrawalRequest(clock, { readback: words }),
  );
  expect(h.port.texts()).toEqual([words]);
  return { h, reading: readbackInFlight(h), words, expiresAt };
}

/** A call with the event tracker whose readback was played to its end. The gate has just armed. */
function armedCall(kind: Kind = 'draft'): Armed {
  const call = openOn(eventHarness(), kind);
  hearOut(call.h, 0);
  expect(readbackInFlight(call.h)).toBe(call.reading);
  return call;
}

/** Everything sent from message `from` on is played to its end; the gate arms after the guard window. */
function hearOut(h: Call, from: number): void {
  playOut(h, ...h.port.texts(from));
  h.scheduler.advanceBy(GUARD_MS - 1);
  expect(pendingOf(h).state, 'inside the guard window').toBe('reading');
  expect(h.flow.consents, 'the end of a reading alone').toEqual([]);
  h.scheduler.advanceBy(1);
  expect(pendingOf(h).state, 'after the guard window').toBe('armed');
}

/** The confirmation was given exactly once, and further ones add nothing. */
function expectConsentedOnce(h: Call, id: string): void {
  expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([id]);
  expect(h.session.gate.pending()).toBeNull();
  press(h, '1');
  h.scheduler.advanceBy(GUARD_MS * 2);
  press(h, '1');
  expect(h.flow.consents).toHaveLength(1);
  expect(h.flow.endings).toEqual([]);
}

/** A 1 now is the one consent. */
function expectOneConsents(h: Call): void {
  const { id } = pendingOf(h);
  const keys = h.flow.gateKeys.length;
  press(h, '1');
  expect(h.flow.gateKeys.slice(keys)).toEqual(['consented']);
  expectConsentedOnce(h, id);
}

/* ------------------------------------------------------------------------------------------ *
 * The messages that take an answer back
 * ------------------------------------------------------------------------------------------ */

interface Stray {
  readonly what: string;
  readonly frame: WireFrame;
}

/** Messages that are evidence about playback and nothing else. */
const EVENTS: readonly Stray[] = [
  { what: 'a second closing event', frame: callSpeaks('off') },
  { what: 'an opening event with nothing waiting to be said', frame: callSpeaks('on') },
  { what: 'a late report of the last piece', frame: piecePlayed('Press 1 now.') },
  { what: 'a late report of another piece', frame: piecePlayed('Something else.') },
  { what: 'a speaking event with another value', frame: callSpeaks('OFF') },
  { what: 'a speaking event without a value', frame: { type: 'info', name: 'agentSpeaking' } },
  { what: 'a speaking event with a field more', frame: { ...callSpeaks('off'), extra: 'x' } },
  { what: 'a piece that is no text', frame: piecePlayed(null) },
  { what: 'a piece with a field more', frame: { ...piecePlayed('Press 1 now.'), extra: 'x' } },
  {
    what: 'an info with an unknown name',
    frame: { type: 'info', name: 'somethingNew', value: 'on' },
  },
  {
    what: 'a message of an unknown type',
    frame: { type: 'something', name: 'agentSpeaking', value: 'off' },
  },
];
const STRAYS: readonly Stray[] = [
  ...EVENTS,
  { what: 'a platform error', frame: { type: 'error', description: 'made up' } },
  { what: 'an interrupt with nothing waiting to be said', frame: cutOff('Made-up') },
];

/**
 * The message arrives, and the tracker takes its answer back. Nothing is said and nothing is
 * consented. Returns the place of the first message sent since.
 */
function takeBack({ h }: Armed, { what, frame }: Stray): number {
  const reading = readbackInFlight(h);
  expect(h.tracker.answer(reading), `before ${what}`).toBe('finished');
  expect(pendingOf(h).state, `before ${what}`).toBe('armed');
  const from = h.port.messages.length;
  receive(h, frame);
  expect(h.tracker.answer(reading), `after ${what}`).toBe('unknown');
  expect(h.port.texts(from), `said after ${what}`).toEqual([]);
  expect(h.flow.consents, what).toEqual([]);
  expect(h.flow.endings, what).toEqual([]);
  return from;
}

/** The key sends nothing: the caller is told so and hears the readback again, once, as a new one. */
function expectReprompted(
  { h, words }: Armed,
  old: UtteranceId,
  what: string,
  key: '1' | '7' = '1',
): void {
  const { id } = pendingOf(h);
  const keys = h.flow.gateKeys.length;
  const from = h.port.messages.length;
  press(h, key);
  expect(h.flow.consents, `a ${key} after ${what}`).toEqual([]);
  expect(h.flow.gateKeys.slice(keys), `a ${key} after ${what}`).toEqual(['reprompted']);
  const reading = readbackInFlight(h);
  expect(reading, 'a new utterance').not.toBe(old);
  // Neither time nor the old reading arms the gate, and nothing more is said.
  h.scheduler.advanceBy(GUARD_MS * 4);
  expect(pendingOf(h)).toMatchObject({ id, state: 'reading', utteranceId: reading });
  expect(h.port.texts(from), `said for the ${key} after ${what}`).toEqual([UNCERTAIN_LINE, words]);
  expect(h.flow.consents, `after ${what}`).toEqual([]);
  expect(h.flow.endings, `after ${what}`).toEqual([]);
}

/** The whole course: taken back, a 1 that does not count, a new reading, and a fresh 1 that does. */
function expectOnlyFreshOneConsents(call: Armed, stray: Stray): void {
  const from = takeBack(call, stray);
  expectReprompted(call, call.reading, stray.what);
  hearOut(call.h, from);
  expectOneConsents(call.h);
}

describe('[T06] a readback whose end is taken back after the gate has armed', () => {
  it('[T06] without such a message a 1 consents once, at each of these moments', () => {
    for (const kind of ['draft', 'withdrawal'] as const) {
      for (const ms of MOMENTS) {
        const { h } = armedCall(kind);
        h.scheduler.advanceBy(ms);
        expectOneConsents(h);
        expect(h.flow.consents[0]?.subject.kind).toBe(kind);
      }
    }
  });

  it.each(STRAYS.flatMap((stray) => MOMENTS.map((ms) => ({ ...stray, stray, ms }))))(
    '[T06] $what, $ms ms after arming: a 1 sends nothing and has the request read again, and a fresh 1 after that sends once (EC-CONS-17)',
    ({ stray, ms }) => {
      const call = armedCall();
      call.h.scheduler.advanceBy(ms);
      expectOnlyFreshOneConsents(call, stray);
    },
  );

  it.each(STRAYS)(
    '[T06] $what after an offer to withdraw: a 1 withdraws nothing and has the offer read again, and a fresh 1 after that withdraws once (EC-CONS-17, -19)',
    (stray) => {
      for (const ms of MOMENTS) {
        const call = armedCall('withdrawal');
        call.h.scheduler.advanceBy(ms);
        expectOnlyFreshOneConsents(call, stray);
        expect(call.h.flow.consents[0]?.subject.kind).toBe('withdrawal');
      }
    },
  );

  it.each(STRAYS)(
    '[T06] $what, then a long silence: nothing is said until the 1, and that 1 sends nothing',
    (stray) => {
      const call = armedCall();
      const { h } = call;
      const from = takeBack(call, stray);
      h.scheduler.advanceBy(HOLD_WAIT_MS * 2);
      expect(h.port.texts(from)).toEqual([]);
      expect(h.flow.consents).toEqual([]);
      expectReprompted(call, call.reading, stray.what);
      hearOut(h, from);
      expectOneConsents(h);
    },
  );

  it.each(STRAYS)(
    '[T06] $what, then the events of a whole reading with nothing new sent: the old reading does not count again',
    (stray) => {
      const call = armedCall();
      const { h, words } = call;
      const from = takeBack(call, stray);
      playOut(h, words);
      h.scheduler.advanceBy(GUARD_MS * 4);
      expect(h.port.texts(from)).toEqual([]);
      expectReprompted(call, call.reading, stray.what);
      hearOut(h, from);
      expectOneConsents(h);
    },
  );

  it.each(STRAYS)(
    '[T06] $what, and then the same for the new reading: still nothing is sent, and the third reading can be confirmed',
    (first) => {
      for (const second of STRAYS) {
        const call = armedCall();
        const { h } = call;
        const from = takeBack(call, first);
        expectReprompted(call, call.reading, first.what);
        hearOut(h, from);
        const reading = readbackInFlight(h);
        const again = takeBack(call, second);
        expectReprompted(call, reading, `${first.what}, then ${second.what}`);
        hearOut(h, again);
        expectOneConsents(h);
      }
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Words the call has not worked out yet
 * ------------------------------------------------------------------------------------------ */

describe('[T06] the caller’s words are not worked out yet as the 1 comes', () => {
  const KINDS = [{ kind: 'draft' }, { kind: 'withdrawal' }] as const;

  /** The caller says something after the gate has armed. The call never works it out. */
  function sayWords(h: Call): void {
    h.scheduler.advanceBy(500);
    receive(h, callerSpeaks('on'));
    h.scheduler.advanceBy(700);
    receive(h, callerSpeaks('off'), wordsFrame('made-up words'));
    expect(h.flow.speeches).toEqual(['made-up words']);
    h.scheduler.advanceBy(200);
  }

  it.each(KINDS)(
    '[T06] a $kind, the end of the reading not taken back: the first 1 does not count and has it read again, and the first fresh 1 after that reading consents once (EC-CONS-25)',
    ({ kind }) => {
      const { h, words } = armedCall(kind);
      const from = h.port.messages.length;
      sayWords(h);
      press(h, '1');
      expect(h.flow.gateKeys).toEqual(['held']);
      expect(h.flow.consents).toEqual([]);
      expect(h.port.texts(from)).toEqual([NOT_COUNTED_LINES[kind], words]);
      press(h, '1');
      expect(h.flow.consents, 'before the new reading has begun to play').toEqual([]);
      // It was sent, and nothing says yet how much of it was heard: it is read once more.
      expect(h.port.texts(from)).toEqual([NOT_COUNTED_LINES[kind], words, UNCERTAIN_LINE, words]);
      hearOut(h, from);
      expectOneConsents(h);
      expect(h.flow.consents[0]?.subject.kind).toBe(kind);
    },
  );

  it.each(KINDS)(
    '[T06] a $kind, and then the end of the reading is taken back: a 1 has it read again, which ends the wait for the words, so the first fresh 1 after it consents once (EC-CONS-17, -25)',
    ({ kind }) => {
      for (const stray of STRAYS) {
        const call = armedCall(kind);
        sayWords(call.h);
        expectOnlyFreshOneConsents(call, stray);
        expect(call.h.flow.consents[0]?.subject.kind).toBe(kind);
      }
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Other keys, and the expiry
 * ------------------------------------------------------------------------------------------ */

describe('[T06] 2, 7 and the expiry after the end of a readback was taken back', () => {
  it.each(STRAYS)(
    '[T06] $what, then 2: the confirmation is cancelled, and the caller is not told that it was uncertain (EC-CONS-10, -20)',
    (stray) => {
      for (const kind of ['draft', 'withdrawal'] as const) {
        const call = armedCall(kind);
        const { h } = call;
        takeBack(call, stray);
        const from = h.port.messages.length;
        press(h, '2');
        expect(h.flow.gateKeys).toEqual(['cancelled']);
        expect(h.flow.reasons()).toEqual(['cancelled']);
        expect(h.session.gate.pending()).toBeNull();
        h.scheduler.advanceBy(HOLD_WAIT_MS * 2);
        press(h, '1');
        h.scheduler.advanceBy(GUARD_MS * 2);
        expect(h.flow.consents).toEqual([]);
        expect(h.port.texts(from)).toEqual([]);
      }
    },
  );

  it.each(STRAYS)(
    '[T06] $what, then 7: the request is read again, that alone sends nothing, and a fresh 1 after the reading sends once (EC-CONS-11)',
    (stray) => {
      const call = armedCall();
      const { h, reading } = call;
      const from = takeBack(call, stray);
      expectReprompted(call, reading, stray.what, '7');
      hearOut(h, from);
      expectOneConsents(h);
    },
  );

  it.each(STRAYS)(
    '[T06] $what, then nothing until the 45 seconds are over: a 1 after that sends nothing (EC-CONS-13)',
    (stray) => {
      const call = armedCall();
      const { h, expiresAt } = call;
      takeBack(call, stray);
      h.scheduler.advanceTo(expiresAt);
      expect(h.flow.reasons()).toEqual(['expired']);
      const from = h.port.messages.length;
      press(h, '1');
      h.scheduler.advanceBy(HOLD_WAIT_MS * 2);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
      expect(h.port.texts(from)).toEqual([]);
      expect(h.session.gate.pending()).toBeNull();
    },
  );

  it.each(STRAYS)(
    '[T06] $what in the last second before the expiry: the 1 sends nothing, and neither does one after the new reading, which ends too late (EC-CONS-13)',
    (stray) => {
      const call = armedCall();
      const { h, words, expiresAt } = call;
      h.scheduler.advanceTo(expiresAt - 1_000);
      const from = takeBack(call, stray);
      const before = h.port.messages.length;
      press(h, '1');
      expect(h.flow.gateKeys).toEqual(['reprompted']);
      expect(h.port.texts(before)).toEqual([UNCERTAIN_LINE, words]);
      playOut(h, ...h.port.texts(from));
      h.scheduler.advanceBy(GUARD_MS);
      expect(h.flow.reasons()).toEqual(['expired']);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * What puts nothing in doubt
 * ------------------------------------------------------------------------------------------ */

interface Doing {
  readonly what: string;
  readonly run: (h: Call) => void;
}

const HARMLESS_KEYS: readonly DtmfKey[] = ['0', '3', '4', '5', '6', '8', '9', '#'];

/** What the caller may do in silence before the 1. */
const DOINGS: readonly Doing[] = [
  {
    what: 'a sound that begins and ends',
    run: (h) => {
      receive(h, callerSpeaks('on'));
      h.scheduler.advanceBy(600);
      receive(h, callerSpeaks('off'));
    },
  },
  {
    what: 'a sound that goes on',
    run: (h) => {
      receive(h, callerSpeaks('on'));
    },
  },
  {
    what: 'words not yet complete',
    run: (h) => {
      receive(h, wordsFrame('made-up', false));
    },
  },
  {
    what: 'complete words that the call has worked out',
    run: (h) => {
      receive(h, wordsFrame('made-up words'));
    },
  },
  {
    what: 'keys that do nothing while a request waits',
    run: (h) => {
      press(h, ...HARMLESS_KEYS);
    },
  },
];

/** Every order of the items. */
function ordersOf<Item>(items: readonly Item[]): Item[][] {
  if (items.length === 0) return [[]];
  return items.flatMap((item, index) =>
    ordersOf(items.toSpliced(index, 1)).map((rest) => [item, ...rest]),
  );
}

/** From now on the call works out all words at once. */
function workOutWords(h: Call): void {
  h.flow.onSpeech = (_text, session) => {
    const latest = h.flow.speechTurns.at(-1);
    if (latest !== undefined) session.gate.understood(latest.turn);
  };
}

/** The caller does these things one after another, and then a 1 consents. */
function expectStillCounts(kind: Kind, doings: readonly Doing[]): void {
  const shown = doings.map(({ what }) => what).join(', ');
  const { h, reading } = armedCall(kind);
  workOutWords(h);
  const from = h.port.messages.length;
  for (const { run } of doings) {
    h.scheduler.advanceBy(200);
    run(h);
  }
  h.scheduler.advanceBy(200);
  expect(h.tracker.answer(reading), shown).toBe('finished');
  expect(pendingOf(h), shown).toMatchObject({ state: 'armed', utteranceId: reading });
  expect(h.flow.consents, shown).toEqual([]);
  expect(h.port.texts(from), shown).toEqual([]);
  expectOneConsents(h);
}

describe('[T06] what the caller does in silence takes no readback back', () => {
  it.each(DOINGS)('[T06] $what, and then a 1: it consents once', (doing) => {
    expectStillCounts('draft', [doing]);
    expectStillCounts('withdrawal', [doing]);
  });

  it('[T06] all of it together, in every order, and then a 1: it consents once', () => {
    for (const order of ordersOf(DOINGS)) expectStillCounts('draft', order);
  });
});

/** The call says one more line after the gate has armed. Returns its ID. */
function sayLine(h: Call, priority: 'answer' | 'outcome' = 'answer'): UtteranceId {
  const id = h.session.speech.say({ priority, render: () => LINE });
  settle(h);
  expect(h.port.texts().at(-1)).toBe(LINE);
  return id;
}

describe('[T06] a later line of the call', () => {
  const PLAYED: readonly WireFrame[] = [
    callSpeaks('on'),
    ...sentencesOf(LINE).map(piecePlayed),
    callSpeaks('off'),
  ];
  const PLACES = [
    'before it has begun to play',
    'as it begins',
    'after its first sentence',
    'after its last sentence',
    'after its end',
  ].map((where, events) => ({ where, events }));

  it.each(PLACES)('[T06] a 1 $where consents once', ({ events }) => {
    expect(PLACES).toHaveLength(PLAYED.length + 1);
    for (const kind of ['draft', 'withdrawal'] as const) {
      const { h, reading } = armedCall(kind);
      const { id } = pendingOf(h);
      sayLine(h);
      for (const frame of PLAYED.slice(0, events)) {
        h.scheduler.advanceBy(300);
        receive(h, frame);
      }
      expect(h.tracker.answer(reading)).toBe('finished');
      press(h, '1');
      expect(h.flow.gateKeys).toEqual(['consented']);
      // The key cuts the line off when it is still being played.
      if (events > 0 && events < PLAYED.length) {
        receive(h, callSpeaks('off'), piecePlayed('It has'), cutOff('It has'));
      }
      expectConsentedOnce(h, id);
    }
  });

  it('[T06] several lines one after another, each played to its end: a 1 after them consents once', () => {
    const { h } = armedCall();
    for (let line = 0; line < 3; line += 1) {
      sayLine(h);
      playOut(h, LINE);
      h.scheduler.advanceBy(1_000);
    }
    expect(h.flow.consents).toEqual([]);
    expectOneConsents(h);
  });

  it.each(EVENTS)(
    '[T06] $what after the later line was played: that is about the later line, and a 1 consents once',
    (stray) => {
      const { h, reading } = armedCall();
      const line = sayLine(h);
      playOut(h, LINE);
      expect(h.tracker.answer(line)).toBe('finished');
      h.scheduler.advanceBy(500);
      receive(h, stray.frame);
      expect(h.tracker.answer(line)).toBe('unknown');
      expect(h.tracker.answer(reading)).toBe('finished');
      expectOneConsents(h);
    },
  );

  it('[T06] a second closing event while the later line has not begun to play is still about the readback: a 1 sends nothing', () => {
    const call = armedCall();
    const { h, reading } = call;
    const from = h.port.messages.length;
    sayLine(h);
    receive(h, callSpeaks('off'));
    expect(h.tracker.answer(reading)).toBe('unknown');
    expectReprompted(call, reading, 'a second closing event');
    hearOut(h, from);
    expectOneConsents(h);
  });

  /* The later line is cut off. */

  /** A message, and how long after the one before it it comes, in milliseconds. */
  type Step = readonly [after: number, frame: WireFrame];

  interface Cut {
    readonly what: string;
    /** From the sending of the line to the interrupt. */
    readonly cut: readonly Step[];
    /** What the caller's voice brings after that. */
    readonly rest: readonly Step[];
  }

  const FIRST = 'This made-up line comes later.';
  const PLAYING: readonly Step[] = [
    [305, callSpeaks('on')],
    [1_435, piecePlayed(FIRST)],
  ];
  const STOPPED: readonly Step[] = [
    [1, callSpeaks('off')],
    [0, piecePlayed('It has')],
    [0, cutOff(`${FIRST} It has`)],
  ];
  const SOUND: readonly Step[] = [[900, callerSpeaks('off')]];
  const SPEECH: readonly Step[] = [...SOUND, [1, wordsFrame('made-up words')]];

  const VOICE_CUTS: readonly Cut[] = [
    { after: SPEECH, sound: 'words that the call works out' },
    { after: SOUND, sound: 'a sound without words' },
  ].flatMap(({ after, sound }) => [
    {
      what: `${sound}, while it plays`,
      cut: [...PLAYING, [580, callerSpeaks('on')], ...STOPPED],
      rest: after,
    },
    {
      what: `${sound}, before any of it was heard`,
      cut: [
        [190, callerSpeaks('on')],
        [2, cutOff()],
      ],
      rest: after,
    },
  ]);
  const KINDS = ['draft', 'withdrawal'] as const;

  function follow(h: Call, steps: readonly Step[]): void {
    for (const [after, frame] of steps) {
      h.scheduler.advanceBy(after);
      receive(h, frame);
    }
  }

  /**
   * The later line is cut off, and the readback was heard all the same: a 1 consents once, right away
   * and also later. The call may say an outcome that was cut off again; that is then played first.
   */
  function expectCutLeavesReadback(kind: Kind, { what, cut, rest }: Cut): void {
    for (const priority of ['answer', 'outcome'] as const) {
      for (const later of [false, true]) {
        const shown = `${what}: ${priority}, ${later ? 'later' : 'right away'}`;
        const { h, reading, words } = armedCall(kind);
        workOutWords(h);
        h.scheduler.advanceBy(500);
        const line = sayLine(h, priority);
        const from = h.port.messages.length;
        follow(h, cut);
        expect(h.tracker.answer(line), shown).toBe('interrupted');
        expect(h.tracker.answer(reading), shown).toBe('finished');
        follow(h, rest);
        if (later) {
          h.scheduler.advanceBy(HOLD_WAIT_MS);
          const again = h.port.texts(from);
          if (again.length > 0) playOut(h, ...again);
        }
        expect(h.port.count(words), `${shown}: the readback is not read again`).toBe(1);
        expect(h.port.count(UNCERTAIN_LINE), shown).toBe(0);
        expect(h.flow.consents, shown).toEqual([]);
        expect(h.tracker.answer(reading), `${shown}, before the 1`).toBe('finished');
        expectOneConsents(h);
        expect(h.flow.consents[0]?.subject.kind).toBe(kind);
      }
    }
  }

  it.each(VOICE_CUTS.flatMap((cut) => KINDS.map((kind) => ({ ...cut, kind }))))(
    '[T06] a $kind, and the caller’s voice cuts the later line off with $what: a 1 consents once',
    ({ kind, ...cut }) => {
      expectCutLeavesReadback(kind, cut);
    },
  );

  it.each(HARMLESS_KEYS.flatMap((key) => KINDS.map((kind) => ({ key, kind }))))(
    '[T06] a $kind, and the key $key cuts the later line off while it plays: a 1 consents once',
    ({ key, kind }) => {
      expectCutLeavesReadback(kind, {
        what: `the key ${key}`,
        cut: [...PLAYING, [580, keyFrame(key)], [4, callSpeaks('off')], ...STOPPED.slice(1)],
        rest: [],
      });
    },
  );

  const DOUBTFUL: readonly { readonly what: string; readonly before: readonly Step[] }[] = [
    { what: 'no sign of the caller’s voice', before: [] },
    { what: 'a key pressed meanwhile', before: [[100, keyFrame('5')]] },
    {
      what: 'a key pressed meanwhile and the caller’s voice',
      before: [
        [100, keyFrame('5')],
        [80, callerSpeaks('on')],
      ],
    },
  ];

  it.each(DOUBTFUL.flatMap((order) => KINDS.map((kind) => ({ ...order, kind }))))(
    '[T06] a $kind, and an interrupt while the later line waits for its first audio, with $what: a 1 sends nothing and has the request read again, and a fresh 1 after that consents once (EC-CONS-17)',
    ({ what, before, kind }) => {
      // What the interrupt was about is not known: the later line may still be played, or not.
      for (const lineIsPlayed of [true, false]) {
        const call = armedCall(kind);
        const { h, reading } = call;
        h.scheduler.advanceBy(500);
        const fromLine = h.port.messages.length;
        sayLine(h);
        follow(h, before);
        h.scheduler.advanceBy(10);
        const fromReading = takeBack(call, { what, frame: cutOff() });
        expectReprompted(call, reading, what);
        hearOut(h, lineIsPlayed ? fromLine : fromReading);
        expectOneConsents(h);
        expect(h.flow.consents[0]?.subject.kind).toBe(kind);
      }
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * The same rule, whatever the tracker is built on
 * ------------------------------------------------------------------------------------------ */

/** A tracker that answers what the test says. An utterance sent is `not-finished` until then. */
interface SettableTracker extends PlaybackTracker {
  /** Sets the answer for an utterance, and tells the listeners. */
  set(id: UtteranceId, answer: PlaybackAnswer): void;
}

function settableTracker(): SettableTracker {
  const answers = new Map<UtteranceId, PlaybackAnswer>();
  const listeners = new Set<(id: UtteranceId) => void>();
  return {
    variant: 'scripted',
    utteranceSent({ id }: SentUtterance): void {
      answers.set(id, 'not-finished');
    },
    observe: () => undefined,
    answer: (id) => answers.get(id) ?? 'not-finished',
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    observedShapes: () => [],
    set(id, answer) {
      answers.set(id, answer);
      for (const listener of [...listeners]) listener(id);
    },
  };
}

interface SetCall extends Armed {
  readonly tracker: SettableTracker;
}

/** The readback in flight is answered `finished`, and the guard window passes. */
function finishSet({ h, tracker }: Pick<SetCall, 'h' | 'tracker'>): void {
  tracker.set(readbackInFlight(h), 'finished');
  h.scheduler.advanceBy(GUARD_MS);
  expect(pendingOf(h).state).toBe('armed');
}

function armedBySetting(kind: Kind): SetCall {
  const h = buildWith(() => settableTracker());
  const call: SetCall = { ...openOn(h, kind), tracker: h.tracker };
  finishSet(call);
  return call;
}

describe('[T06] any tracker that no longer answers finished for the reading that armed the gate', () => {
  const OTHER_ANSWERS = PLAYBACK_ANSWERS.filter((answer) => answer !== 'finished');

  it.each(OTHER_ANSWERS)(
    '[T06] the answer becomes "%s": no 1 consents as long as no new reading has finished',
    (answer) => {
      for (const kind of ['draft', 'withdrawal'] as const) {
        for (const ms of MOMENTS) {
          const { h, tracker, reading } = armedBySetting(kind);
          h.scheduler.advanceBy(ms);
          const from = h.port.messages.length;
          tracker.set(reading, answer);
          settle(h);
          expect(h.port.texts(from), 'nothing is said as it changes').toEqual([]);
          expect(h.flow.consents).toEqual([]);
          for (let passed = 0; passed < HOLD_WAIT_MS * 2; passed += 500) {
            press(h, '1');
            const when = `a 1 ${String(passed)} ms after the change`;
            expect(h.flow.consents, when).toEqual([]);
            expect(pendingOf(h).state, when).not.toBe('armed');
            h.scheduler.advanceBy(500);
          }
          expect(h.flow.endings).toEqual([]);
        }
      }
    },
  );

  it.each(OTHER_ANSWERS.flatMap((answer) => (['1', '7'] as const).map((key) => ({ answer, key }))))(
    '[T06] the answer becomes "$answer": a $key has the readback read again, and a fresh 1 after that reading consents once',
    ({ answer, key }) => {
      for (const kind of ['draft', 'withdrawal'] as const) {
        for (const ms of MOMENTS) {
          const call = armedBySetting(kind);
          const { h, tracker, reading } = call;
          h.scheduler.advanceBy(ms);
          tracker.set(reading, answer);
          expectReprompted(call, reading, 'the change', key);
          finishSet(call);
          expectOneConsents(h);
        }
      }
    },
  );

  it.each(OTHER_ANSWERS)(
    '[T06] the answer for another line becomes "%s": the readback was heard all the same, and a 1 consents once',
    (answer) => {
      const { h, tracker, reading } = armedBySetting('draft');
      const line = sayLine(h);
      tracker.set(line, 'finished');
      tracker.set(line, answer);
      expect(tracker.answer(reading)).toBe('finished');
      expectOneConsents(h);
    },
  );

  it('[T06] the listeners are called again and the answer is still "finished": a 1 consents once', () => {
    const { h, tracker, reading } = armedBySetting('draft');
    tracker.set(reading, 'finished');
    h.scheduler.advanceBy(GUARD_MS);
    expectOneConsents(h);
  });
});
