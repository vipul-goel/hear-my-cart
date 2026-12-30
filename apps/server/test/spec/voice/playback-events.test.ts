import { readFileSync, readdirSync } from 'node:fs';

import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import type {
  EventPlaybackTracker,
  EventPlaybackTrackerDeps,
  PlaybackTracker,
  UtteranceId,
} from '../../../src/voice/session/index.js';
import type { DtmfKey } from '../../../src/voice/twilio/types.js';
import {
  GUARD_MS,
  HOLD_WAIT_MS,
  NOT_COUNTED_LINES,
  OPENING_MS,
  QUIET_MS,
  READBACK_A,
  SENTENCE_MS,
  START_MS,
  UNCERTAIN_LINE,
  WITHDRAW_OFFER,
  arrive,
  buildWith,
  callSpeaks,
  callerSpeaks,
  cutOff,
  draftRequest,
  eventHarness,
  keyFrame,
  openConfirmation,
  pauseOnStar,
  pendingOf,
  piecePlayed,
  playOut,
  press,
  readbackInFlight,
  receive,
  sentencesOf,
  settle,
  startPlaying,
  withdrawalRequest,
  wordsFrame,
  type Harness,
  type WireFrame,
} from './consent-harness.js';

/*
 * The consent gate with the tracker that reads the platform's events about speech. The rule is that
 * a 1 sends only after the whole readback was reported as played, in the one order live calls have
 * shown for speech that nobody cut off, and the guard window has then passed. In every other case it
 * sends nothing. The order and the spacing of the events are those of live calls, and so are the
 * `on` and `off` of the speaking events and a piece played, with its text, as a sentence ends. Every
 * text is made up.
 */

type Evented = Harness<EventPlaybackTracker>;

/** A readback of three sentences, so that events have a middle. */
const READBACK = 'Made-up readback, two packets to one. Ask the cashier for this? Press 1 now.';
const PIECES = sentencesOf(READBACK);

/** Opens a request with this readback, which has just been sent. */
function openReading(h: Evented, readback = READBACK): UtteranceId {
  openConfirmation(h, (clock) => draftRequest(clock, { readback }));
  expect(h.port.texts().at(-1)).toBe(readback);
  return readbackInFlight(h);
}

function expectNothingSent(h: Evented, when: string): void {
  expect(h.flow.consents, when).toEqual([]);
}

/** The gate stays closed for a while, and a 1 at the end of it sends nothing. */
function expectStaysClosed(h: Evented, when: string, forMs = GUARD_MS * 4): void {
  for (let passed = 0; passed < forMs; passed += 100) {
    expect(h.session.gate.pending()?.state ?? 'none', when).not.toBe('armed');
    h.scheduler.advanceBy(100);
  }
  expect(h.session.gate.pending()?.state ?? 'none', when).not.toBe('armed');
  press(h, '1');
  h.scheduler.advanceBy(GUARD_MS * 2);
  expectNothingSent(h, when);
}

/** The gate is armed: a 1 sends the one request, and another 1 sends nothing more. */
function expectOneSends(h: Evented): void {
  const { id, state } = pendingOf(h);
  expect(state).toBe('armed');
  press(h, '1');
  expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([id]);
  press(h, '1');
  h.scheduler.advanceBy(GUARD_MS * 2);
  press(h, '1');
  expect(h.flow.consents).toHaveLength(1);
  expect(h.session.gate.pending()).toBeNull();
}

/** Plays out what was sent from message `from` on, and lets the guard window pass. */
function hearOut(h: Evented, from: number): void {
  playOut(h, ...h.port.texts(from));
  h.scheduler.advanceBy(GUARD_MS);
}

/**
 * The caller is never locked out: a new reading that is played to its end lets a fresh 1 send. A 1
 * the gate is not sure about has the request read again, at the most twice here.
 */
function expectFreshOneSends(h: Evented, from: number): void {
  hearOut(h, from);
  for (let more = 0; more < 2 && pendingOf(h).state !== 'armed'; more += 1) {
    const before = h.port.messages.length;
    press(h, '1');
    expectNothingSent(h, 'a 1 while the gate is closed');
    hearOut(h, before);
  }
  expectOneSends(h);
}

/** Every order of the items. */
function ordersOf<Item>(items: readonly Item[]): Item[][] {
  if (items.length === 0) return [[]];
  return items.flatMap((item, index) =>
    ordersOf(items.toSpliced(index, 1)).map((rest) => [item, ...rest]),
  );
}

/* ------------------------------------------------------------------------------------------ *
 * The recorded kinds of sequence
 * ------------------------------------------------------------------------------------------ */

interface Step {
  readonly at: number;
  readonly sent?: { readonly line: string; readonly text: string };
  readonly received?: WireFrame;
}
interface Fixture {
  readonly steps: readonly Step[];
  readonly answers: Readonly<Record<string, string>>;
}

const FIXTURES = new URL('../../../../../fixtures/relay/speech/', import.meta.url);
const names = readdirSync(FIXTURES).filter((name) => name.endsWith('.json'));
const LINES = names.flatMap((file) => {
  const { steps, answers } = JSON.parse(readFileSync(new URL(file, FIXTURES), 'utf8')) as Fixture;
  return Object.entries(answers).map(([line, answer]) => ({
    name: file.replace('.json', ''),
    line,
    answer,
    steps,
  }));
});
const isClosing = ({ received }: Step): boolean =>
  received?.name === 'agentSpeaking' && received.value === 'off';

/** Plays the steps to the session at their times. The line named is read back by the gate. */
function replay(h: Evented, steps: readonly Step[], readback: string): void {
  for (const { at, sent, received } of steps) {
    h.scheduler.advanceTo(START_MS + at);
    if (sent !== undefined) {
      if (sent.line === readback) {
        h.session.gate.begin(draftRequest(h.scheduler, { readback: sent.text }));
      } else {
        h.session.speech.say({ priority: 'answer', render: () => sent.text });
      }
      settle(h);
      expect(h.port.texts().at(-1), 'the line goes out at once').toBe(sent.text);
    }
    if (received !== undefined) receive(h, received);
  }
}

describe('[T06] the recorded kinds of sequence, with a readback in place of a line', () => {
  it('[T06] there are sequences of both kinds: played to the end, and cut off', () => {
    const answers = LINES.map(({ answer }) => answer);
    expect(new Set(answers)).toEqual(new Set(['finished', 'interrupted']));
    expect(LINES.length).toBeGreaterThanOrEqual(8);
  });

  it.each(LINES.filter(({ answer }) => answer === 'finished'))(
    '[T06] $name, the readback as "$line": the gate arms only at the end plus the guard window, and a 1 then sends once',
    ({ steps, line }) => {
      const h = eventHarness();
      h.session.start();
      const end = steps.findLastIndex(isClosing);
      replay(h, steps.slice(0, end), line);
      expect(pendingOf(h).state, 'before the closing event').toBe('reading');
      replay(h, steps.slice(end, end + 1), line);
      expect(h.tracker.answer(readbackInFlight(h))).toBe('finished');
      h.scheduler.advanceBy(GUARD_MS - 1);
      expect(pendingOf(h).state).toBe('reading');
      h.scheduler.advanceBy(1);
      expectOneSends(h);
    },
  );

  it.each(LINES.filter(({ answer }) => answer === 'finished'))(
    '[T06] $name, the readback as "$line": whatever comes after its end sends nothing by itself (EC-CONS-03)',
    ({ steps, line }) => {
      const h = eventHarness();
      h.session.start();
      replay(h, steps, line);
      h.scheduler.advanceBy(HOLD_WAIT_MS);
      expectNothingSent(h, 'no key was pressed for the readback');
      expect(pendingOf(h).state).toBe('armed');
    },
  );

  it.each(LINES.filter(({ answer }) => answer === 'interrupted'))(
    '[T06] $name, the readback as "$line": it never arms the gate, and only the reading after it does (EC-CONS-01, -07, -09)',
    ({ name, steps, line }) => {
      const h = eventHarness();
      h.session.start();
      const byKey = steps.some(({ received }) => received?.type === 'dtmf');
      const cut = steps.findIndex(({ received }) => received?.type === 'interrupt');
      const first = steps.findIndex(({ received }) => received !== undefined);
      // After a key the gate gives its own answer, so the lines and events of another are left out.
      const own = steps.filter(({ sent }, index) => sent === undefined || index < first);
      const after = steps.length - own.length;
      replay(h, steps.slice(0, first), line);
      const cutReading = readbackInFlight(h);
      const before = h.port.messages.length;
      replay(h, byKey ? own.slice(first, cut + 1 - after) : own.slice(first), line);
      expect(h.tracker.answer(cutReading), name).toBe('interrupted');
      expect(h.session.gate.pending()?.state).toBe('reading');
      if (!byKey) h.scheduler.advanceBy(QUIET_MS);
      const readback = steps.find(({ sent }) => sent?.line === line)?.sent?.text;
      expect(h.port.texts(before)).toEqual(byKey ? [UNCERTAIN_LINE, readback] : [readback]);
      expect(readbackInFlight(h)).not.toBe(cutReading);
      h.scheduler.advanceBy(GUARD_MS * 4);
      expect(pendingOf(h).state).toBe('reading');
      for (const { turn } of h.flow.speechTurns) h.session.gate.understood(turn);
      hearOut(h, before);
      expectOneSends(h);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * An early 1
 * ------------------------------------------------------------------------------------------ */

interface Timed {
  /** How long after the event before it, in milliseconds. */
  readonly after: number;
  readonly frame: WireFrame;
}

const CLEAN: readonly Timed[] = [
  { after: OPENING_MS, frame: callSpeaks('on') },
  ...PIECES.map((piece) => ({ after: SENTENCE_MS, frame: piecePlayed(piece) })),
  { after: 1, frame: callSpeaks('off') },
];
const LABELS = ['the opening event', 'piece 1', 'piece 2', 'piece 3', 'the closing event'];

function deliver(h: Evented, events: readonly Timed[]): void {
  for (const { after, frame } of events) {
    h.scheduler.advanceBy(after);
    receive(h, frame);
  }
}

describe('[T06] an early 1, with the platform’s events for a readback nobody cut off', () => {
  const places = LABELS.flatMap((label, index) => [
    { index, label, where: 'in the same millisecond, just before', wait: 0 },
    { index, label, where: 'one millisecond before', wait: 1 },
  ]);
  it.each(places)(
    '[T06] a 1 $where $label sends nothing, nor does the end of that reading; a fresh 1 after the next one sends (EC-CONS-01, -05)',
    ({ index, wait }) => {
      for (const answeredAtOnce of [true, false]) {
        const h = eventHarness();
        openReading(h);
        deliver(h, CLEAN.slice(0, index));
        const next = CLEAN[index];
        if (next === undefined) throw new Error('There is no such event.');
        h.scheduler.advanceBy(next.after - wait);
        const before = h.port.messages.length;
        arrive(h, keyFrame('1'));
        if (answeredAtOnce) settle(h);
        h.scheduler.advanceBy(wait);
        arrive(h, next.frame);
        settle(h);
        deliver(h, CLEAN.slice(index + 1));
        expectNothingSent(h, 'the early 1');
        for (let passed = 0; passed < 2_000; passed += 100) {
          h.scheduler.advanceBy(100);
          expect(pendingOf(h).state, `${String(passed)} ms after the old reading`).toBe('reading');
        }
        expectNothingSent(h, 'the end of the reading the 1 came over');
        expect(h.port.texts(before)).toEqual([UNCERTAIN_LINE, READBACK]);
        expectFreshOneSends(h, before);
      }
    },
  );

  it.each([0, 1, GUARD_MS - 1])(
    '[T06] a 1 at %i ms after the closing event sends nothing; a fresh 1 after the guard window sends (EC-CONS-02)',
    (ms) => {
      const h = eventHarness();
      openReading(h);
      deliver(h, CLEAN);
      h.scheduler.advanceBy(ms);
      press(h, '1');
      expectNothingSent(h, 'a 1 in the guard window');
      expect(h.flow.gateKeys).toEqual(['discarded']);
      h.scheduler.advanceBy(GUARD_MS - ms);
      expectNothingSent(h, 'the end of the guard window');
      expectOneSends(h);
    },
  );

  it('[T06] the first 1 that can send is one at the very end of the guard window, and it sends once', () => {
    const h = eventHarness();
    openReading(h);
    deliver(h, CLEAN);
    for (let ms = 0; ms < GUARD_MS; ms += 1) {
      expect(pendingOf(h).state, `${String(ms)} ms after the end`).toBe('reading');
      h.scheduler.advanceBy(1);
    }
    expectOneSends(h);
  });

  it('[T06] a burst of ones over the whole reading and the guard window sends nothing (EC-CONS-05)', () => {
    const h = eventHarness();
    openReading(h);
    for (const { after, frame } of CLEAN) {
      h.scheduler.advanceBy(after);
      arrive(h, keyFrame('1'));
      arrive(h, frame);
      arrive(h, keyFrame('1'));
      settle(h);
    }
    for (let passed = 0; passed < GUARD_MS; passed += 50) {
      press(h, '1');
      h.scheduler.advanceBy(50);
    }
    expectNothingSent(h, 'ones over the reading');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Incomplete evidence
 * ------------------------------------------------------------------------------------------ */

const NOT_A_STATE: readonly unknown[] = [
  'ON',
  'On',
  'OFF',
  'Off',
  'on ',
  ' off',
  '',
  'true',
  true,
  false,
  1,
  0,
  null,
  {},
  { value: 'on' },
  ['off'],
  undefined,
];

interface Broken {
  readonly what: string;
  readonly events: readonly Timed[];
}

const at = (index: number): Timed => CLEAN[index] ?? { after: 0, frame: {} };
const instead = (index: number, frame: WireFrame): Timed[] =>
  CLEAN.toSpliced(index, 1, { after: at(index).after, frame });
/** The clean sequence with one more event right before the one at `index`. */
const plus = (index: number, frame: WireFrame): Timed[] =>
  CLEAN.toSpliced(index, 0, { after: 0, frame });
const LAST = CLEAN.length - 1;
const show = (value: unknown): string => JSON.stringify(value) ?? 'missing';
const words = (text: string): string[] => text.split(' ');

const MISSING: readonly Broken[] = LABELS.map((label, index) => ({
  what: `${label} missing`,
  events: CLEAN.toSpliced(index, 1),
}));
const REPEATED: readonly Broken[] = LABELS.slice(0, LAST).map((label, index) => ({
  what: `${label} twice`,
  events: plus(index + 1, at(index).frame),
}));
const VALUES: readonly Broken[] = NOT_A_STATE.flatMap((value) => [
  { what: `the opening event with ${show(value)}`, events: instead(0, callSpeaks(value)) },
  { what: `the closing event with ${show(value)}`, events: instead(LAST, callSpeaks(value)) },
]);
const SWAPPED: readonly Broken[] = [
  { what: 'the opening event with "off"', events: instead(0, callSpeaks('off')) },
  { what: 'the closing event with "on"', events: instead(LAST, callSpeaks('on')) },
];
const FIELDS: readonly Broken[] = LABELS.flatMap((label, index) => [
  {
    what: `${label} with a field more`,
    events: instead(index, { ...at(index).frame, extra: 'x' }),
  },
  {
    what: `${label} with its name in capitals`,
    events: instead(index, {
      ...at(index).frame,
      name: String(at(index).frame.name).toUpperCase(),
    }),
  },
]);
const TEXTS: readonly Broken[] = PIECES.flatMap((piece, index) => {
  const place = `piece ${String(index + 1)}`;
  const bad = (what: string, value: unknown): Broken => ({
    what: `${place} ${what}`,
    events: instead(index + 1, piecePlayed(value)),
  });
  return [
    bad('without its last word', words(piece).slice(0, -1).join(' ')),
    bad('without its first word', words(piece).slice(1).join(' ')),
    bad('with a word more', `${piece} please`),
    bad('with its last word twice', `${piece} ${words(piece).at(-1) ?? ''}`),
    bad('in other words', 'Something else was played here.'),
    bad('in the words of an earlier line', 'A made-up answer.'),
    bad('empty', ''),
    bad('no text', null),
    bad('a number', 7),
    bad('a list', [piece]),
  ];
});

/** Hands over the events of a broken sequence and checks that the readback stays closed for ever. */
function expectNeverArms({ what, events }: Broken): void {
  const h = eventHarness();
  h.flow.onStarted = (session) => {
    session.speech.say({ priority: 'answer', render: () => 'A made-up answer.' });
  };
  h.session.start();
  settle(h);
  playOut(h, 'A made-up answer.');
  h.session.gate.begin(draftRequest(h.scheduler, { readback: READBACK }));
  settle(h);
  const reading = readbackInFlight(h);
  deliver(h, events);
  expect(h.tracker.answer(reading), what).toBe('unknown');
  h.scheduler.advanceBy(GUARD_MS * 4);
  expect(pendingOf(h).state, what).toBe('reading');
  // Neither time nor a whole sequence that belongs to nothing sent makes up for it.
  deliver(h, CLEAN);
  expect(h.tracker.answer(reading), `${what}, then a clean sequence`).toBe('unknown');
  h.scheduler.advanceBy(GUARD_MS * 4);
  expect(pendingOf(h).state, what).toBe('reading');
  expect(readbackInFlight(h)).toBe(reading);
  const before = h.port.messages.length;
  press(h, '1');
  expectNothingSent(h, what);
  expect(h.flow.gateKeys, what).toEqual(['reprompted']);
  expect(h.port.texts(before), what).toEqual([UNCERTAIN_LINE, READBACK]);
  expect(h.tracker.answer(reading), what).not.toBe('finished');
}

describe('[T06] incomplete evidence never arms the gate', () => {
  it('[T06] the clean sequence these are made from does arm it', () => {
    const h = eventHarness();
    openReading(h);
    deliver(h, CLEAN);
    h.scheduler.advanceBy(GUARD_MS);
    expectOneSends(h);
  });

  it.each(MISSING)('[T06] $what: unknown for ever (EC-CONS-17)', expectNeverArms);
  it.each(REPEATED)('[T06] $what: unknown for ever (EC-CONS-17)', expectNeverArms);
  it.each(VALUES)('[T06] $what: unknown for ever (EC-CONS-17)', expectNeverArms);
  it.each(SWAPPED)('[T06] $what: unknown for ever (EC-CONS-17)', expectNeverArms);
  it.each(FIELDS)('[T06] $what: unknown for ever (EC-CONS-17)', expectNeverArms);
  it.each(TEXTS)('[T06] $what: unknown for ever (EC-CONS-17)', expectNeverArms);

  it('[T06] of all orders of the five events only the one seen on live calls arms the gate (EC-CONS-17)', () => {
    const armed = ordersOf(CLEAN.map((_, index) => index)).filter((order) => {
      const h = eventHarness();
      const reading = openReading(h);
      deliver(
        h,
        order.map((index) => ({ after: 1, frame: at(index).frame })),
      );
      h.scheduler.advanceBy(GUARD_MS * 2);
      const isArmed = pendingOf(h).state === 'armed';
      expect(h.tracker.answer(reading) === 'finished', order.join()).toBe(isArmed);
      press(h, '1');
      expect(h.flow.consents.length, order.join()).toBe(isArmed ? 1 : 0);
      return isArmed;
    });
    expect(armed).toEqual([[0, 1, 2, 3, 4]]);
  });

  it.each([0, 1, GUARD_MS - 1])(
    '[T06] the closing event again, %i ms after the first: the gate stays closed (EC-CONS-17)',
    (ms) => {
      const h = eventHarness();
      openReading(h);
      deliver(h, [...CLEAN, { after: ms, frame: callSpeaks('off') }]);
      expectStaysClosed(h, 'the closing event came twice');
    },
  );

  it.each(LABELS.map((label, index) => ({ label, index })).slice(0, LAST))(
    '[T06] $label again, one millisecond after the closing event: the gate stays closed (EC-CONS-17)',
    ({ label, index }) => {
      const h = eventHarness();
      openReading(h);
      deliver(h, [...CLEAN, { after: 1, frame: at(index).frame }]);
      expectStaysClosed(h, `${label} came again after the end`);
    },
  );

  it.each(LABELS.map((label, index) => ({ label, index })).slice(1))(
    '[T06] an unknown event just before $label: the gate stays closed (EC-CONS-17)',
    ({ index }) => {
      const strange: readonly WireFrame[] = [
        { type: 'info', name: 'somethingNew', value: 'on' },
        { type: 'info', name: 'agentSpeakingNow', value: 'off' },
        { type: 'info' },
        { type: 'something', name: 'agentSpeaking', value: 'off' },
      ];
      for (const frame of strange) {
        const h = eventHarness();
        const reading = openReading(h);
        deliver(h, plus(index, frame));
        expect(h.tracker.answer(reading), show(frame)).toBe('unknown');
        expectStaysClosed(h, show(frame));
      }
    },
  );

  it.each(LABELS.map((label, index) => ({ label, index })))(
    '[T06] a platform error just before $label: the reading it hit never arms the gate, only the one after it',
    ({ index }) => {
      const h = eventHarness();
      const reading = openReading(h);
      const before = h.port.messages.length;
      deliver(h, plus(index, { type: 'error', description: 'made up' }));
      expect(h.port.texts(before), 'it is read again').toEqual([READBACK]);
      expect(h.tracker.answer(reading)).not.toBe('finished');
      expect(readbackInFlight(h)).not.toBe(reading);
      h.scheduler.advanceBy(GUARD_MS * 4);
      expect(pendingOf(h).state).toBe('reading');
      expectNothingSent(h, 'the reading the error hit');
      expectFreshOneSends(h, before);
    },
  );
});

describe('[T06] events about another line never count for the readback', () => {
  const OTHER = 'This line comes first. It has two sentences.';

  /** Says a line and opens the readback right after it. Both have been sent. */
  function openBehind(line: string, readback = READBACK): Evented {
    const h = eventHarness();
    h.flow.onStarted = (session) => {
      session.speech.say({ priority: 'answer', render: () => line });
      session.gate.begin(draftRequest(h.scheduler, { readback }));
    };
    h.session.start();
    settle(h);
    expect(h.port.texts()).toEqual([line, readback]);
    return h;
  }

  it.each([
    { what: 'another line', line: OTHER, readback: READBACK },
    { what: 'a line with the very words of the readback', line: READBACK, readback: READBACK },
    {
      what: 'a line that ends in the words of the readback',
      line: OTHER,
      readback: 'It has two sentences.',
    },
    {
      what: 'a line that begins with the words of the readback',
      line: OTHER,
      readback: 'This line comes first.',
    },
  ])(
    '[T06] only $what, sent before it, was played: the gate stays closed (EC-CONS-18)',
    ({ line, readback }) => {
      const h = openBehind(line, readback);
      playOut(h, line);
      expect(h.tracker.answer(readbackInFlight(h))).not.toBe('finished');
      expectStaysClosed(h, 'only the line before it was played');
    },
  );

  it('[T06] played to its end together with the line before it, the readback counts', () => {
    const h = openBehind(OTHER);
    playOut(h, OTHER, READBACK);
    h.scheduler.advanceBy(GUARD_MS);
    expectOneSends(h);
  });

  it('[T06] a line sent while the readback plays: the gate waits for the end of the whole stretch', () => {
    const h = eventHarness();
    openReading(h);
    startPlaying(h, 1, READBACK);
    h.session.speech.say({ priority: 'answer', render: () => OTHER });
    settle(h);
    for (const piece of [...PIECES.slice(1), ...sentencesOf(OTHER)]) {
      h.scheduler.advanceBy(SENTENCE_MS);
      receive(h, piecePlayed(piece));
      expect(pendingOf(h).state).toBe('reading');
    }
    expectNothingSent(h, 'the stretch has not closed');
  });

  it('[T06] the readback was left out of a stretch that played the lines around it: the gate stays closed', () => {
    const h = openBehind(OTHER);
    h.session.speech.say({ priority: 'answer', render: () => 'A last line.' });
    settle(h);
    playOut(h, OTHER, 'A last line.');
    expectStaysClosed(h, 'the readback was not played');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The same words read again
 * ------------------------------------------------------------------------------------------ */

const OLD_END = [
  { name: 'closing', frame: callSpeaks('off') },
  { name: 'played', frame: piecePlayed('Ask the') },
  { name: 'interrupt', frame: cutOff('Made-up readback, two packets to one. Ask the') },
] as const;
const SENT = { name: 'sent', frame: null } as const;

describe('[T06] a readback read again with the same words', () => {
  it.each(
    ordersOf([...OLD_END, SENT]).map((order) => ({
      order,
      shown: order.map(({ name }) => name).join(', '),
    })),
  )(
    '[T06] after a key, in the order $shown: the events of the old reading never count for the new one (EC-CONS-01)',
    ({ order }) => {
      for (const key of ['1', '7'] as const) {
        const h = eventHarness();
        const old = openReading(h);
        startPlaying(h, 1, READBACK);
        const before = h.port.messages.length;
        arrive(h, keyFrame(key));
        for (const { frame } of order) {
          if (frame === null) settle(h);
          else arrive(h, frame);
        }
        settle(h);
        h.scheduler.advanceBy(GUARD_MS * 4);
        expect(h.tracker.answer(old)).not.toBe('finished');
        expect(pendingOf(h).state).toBe('reading');
        expectNothingSent(h, 'the old reading');
        const events = order.filter(({ frame }) => frame !== null);
        if (events.every((event, index) => event === OLD_END[index])) {
          expect(h.port.texts(before)).toEqual([UNCERTAIN_LINE, READBACK]);
          hearOut(h, before);
          expectOneSends(h);
        } else {
          // Not an order seen on a live call. The new reading may count as cut off with the old one.
          press(h, '1');
          expectNothingSent(h, 'a 1 with nothing new played');
          h.scheduler.advanceBy(HOLD_WAIT_MS);
          expect(readbackInFlight(h)).not.toBe(old);
          expect(pendingOf(h).state).toBe('reading');
          expectFreshOneSends(h, before);
        }
      }
    },
  );

  it.each([0, 1, 2, 3, 4])(
    '[T06] a key that cut nothing off: the old reading goes on for %i more events before the new one is sent, plays to its end, and never counts for the new one',
    (more) => {
      const h = eventHarness();
      const old = openReading(h);
      deliver(h, CLEAN.slice(0, 1));
      const before = h.port.messages.length;
      arrive(h, keyFrame('1'));
      const rest = CLEAN.slice(1);
      for (const [index, { frame }] of rest.entries()) {
        if (index === more) settle(h);
        arrive(h, frame);
      }
      settle(h);
      expect(readbackInFlight(h)).not.toBe(old);
      expect(h.tracker.answer(readbackInFlight(h))).not.toBe('finished');
      h.scheduler.advanceBy(GUARD_MS * 4);
      expect(pendingOf(h).state).toBe('reading');
      expectFreshOneSends(h, before);
    },
  );

  it.each([0, 1, 2, 3])(
    '[T06] the caller’s voice cut the reading, and the last events of it but %i come only after the new reading was sent: they never count for it (EC-CONS-07)',
    (inTime) => {
      const h = eventHarness();
      openReading(h);
      startPlaying(h, 1, READBACK);
      const before = h.port.messages.length;
      const frames = OLD_END.map(({ frame }) => frame);
      receive(h, callerSpeaks('on'), ...frames.slice(0, inTime));
      h.scheduler.advanceBy(800);
      receive(h, callerSpeaks('off'), wordsFrame('hello there'));
      h.scheduler.advanceBy(HOLD_WAIT_MS);
      expect(h.port.texts(before)).toEqual([READBACK]);
      receive(h, ...frames.slice(inTime));
      h.scheduler.advanceBy(GUARD_MS * 4);
      expect(h.session.gate.pending()?.state).toBe('reading');
      press(h, '1');
      expectNothingSent(h, 'late events of the reading that was cut off');
    },
  );

  it('[T06] the end of the old reading comes, whole, only after the caller’s words had the same words read again: a 1 sends nothing', () => {
    const h = eventHarness();
    openReading(h);
    deliver(h, CLEAN.slice(0, 2));
    receive(h, wordsFrame('hello there'));
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.port.count(READBACK)).toBe(2);
    deliver(h, CLEAN.slice(2));
    expect(h.tracker.answer(readbackInFlight(h))).not.toBe('finished');
    expectStaysClosed(h, 'the end of the old reading');
  });

  it('[T06] 7 after a readback that was heard: a second report of its end, or of its last piece and its end, never counts for the repeat (EC-CONS-11)', () => {
    for (const late of [CLEAN.slice(-1), CLEAN.slice(-2), CLEAN.slice(1)]) {
      const h = eventHarness();
      openReading(h);
      deliver(h, CLEAN);
      h.scheduler.advanceBy(GUARD_MS);
      const before = h.port.messages.length;
      press(h, '7');
      expect(h.port.texts(before)).toEqual([READBACK]);
      deliver(h, late);
      expectStaysClosed(h, 'the repeat has not been played');
    }
  });

  it('[T06] an interrupt right after the closing event takes the end back: the guard window never ends, and a 1 sends nothing', () => {
    for (const ms of [0, 1, GUARD_MS - 1]) {
      const h = eventHarness();
      openReading(h);
      deliver(h, CLEAN);
      h.scheduler.advanceBy(ms);
      receive(h, cutOff(READBACK));
      expectStaysClosed(h, `an interrupt ${String(ms)} ms after the end`);
    }
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Any call at all: a platform that keeps count of what the caller really heard
 * ------------------------------------------------------------------------------------------ */

interface Spoken {
  readonly text: string;
  /** When its last sentence had been played, or null: not yet, or cut off. */
  heardAt: number | null;
}

interface WalkCounts {
  consents: number;
  cuts: number;
}

/**
 * Plays a random call and checks each consent against what the caller really heard. The same words
 * are read back each time, the hardest case. With `faults`, events about speech are also lost,
 * repeated, or handed over late, behind later ones.
 */
function walk(
  seed: number,
  faults: boolean,
  h: Harness<PlaybackTracker> = eventHarness(),
): WalkCounts {
  const random = createSeededRandom(seed);
  const chance = (percent: number): boolean => random.nextInt(100) < percent;
  const trace: string[] = [];
  const said: Spoken[] = [];
  const held: { frame: WireFrame; behind: number }[] = [];
  const counts: WalkCounts = { consents: 0, cuts: 0 };
  let read = 0;
  /** The first line that has not been played or cut off, and how much of it was played. */
  let next = 0;
  let sentence = 0;
  let playing = false;

  const collect = (): void => {
    for (const text of h.port.texts(read)) said.push({ text, heardAt: null });
    read = h.port.messages.length;
  };
  const pass = (ms: number): void => {
    h.scheduler.advanceBy(ms);
    collect();
  };
  const hand = (frame: WireFrame): void => {
    trace.push(`${String(h.scheduler.now() - START_MS)} ${JSON.stringify(frame)}`);
    arrive(h, frame);
    if (chance(60)) pass(random.nextInt(3));
  };
  const report = (frame: WireFrame): void => {
    for (const entry of held) entry.behind -= 1;
    if (faults && chance(4)) return;
    if (faults && chance(6)) held.push({ frame, behind: 1 + random.nextInt(4) });
    else hand(frame);
    if (faults && chance(4)) hand(frame);
    for (const entry of held.filter(({ behind }) => behind <= 0)) {
      held.splice(held.indexOf(entry), 1);
      hand(entry.frame);
    }
  };
  const cut = (): WireFrame[] => {
    const line = said[next];
    if (line === undefined) return [];
    counts.cuts += 1;
    const part = (sentencesOf(line.text)[sentence] ?? '').slice(0, 7).trimEnd();
    const wasPlaying = playing;
    next = said.length;
    sentence = 0;
    playing = false;
    return wasPlaying ? [callSpeaks('off'), piecePlayed(part), cutOff(part)] : [cutOff()];
  };
  const play = (): void => {
    const line = said[next];
    if (!playing) {
      if (line === undefined) return;
      playing = true;
      report(callSpeaks('on'));
    } else if (line === undefined) {
      playing = false;
      report(callSpeaks('off'));
    } else {
      const pieces = sentencesOf(line.text);
      // Two sentences can share one event.
      const from = sentence;
      sentence = Math.min(from + (chance(20) ? 2 : 1), pieces.length);
      const piece = pieces.slice(from, sentence).join(' ');
      if (sentence === pieces.length) {
        line.heardAt = h.scheduler.now();
        next += 1;
        sentence = 0;
      }
      report(piecePlayed(piece));
    }
  };
  const key = (digit: DtmfKey): void => {
    // What the platform has not begun to play, a key may or may not take off its list.
    const events = playing || chance(50) ? cut() : [];
    hand(keyFrame(digit));
    for (const event of events) report(event);
  };

  h.flow.onSpeech = (_, session) => {
    if (chance(70)) {
      const turn = h.flow.speechTurns.at(-1)?.turn;
      if (turn !== undefined) session.gate.understood(turn);
    }
  };
  h.session.start();
  for (let step = 0; step < 1_500; step += 1) {
    if (h.session.gate.pending() === null) {
      h.session.gate.begin(draftRequest(h.scheduler, { readback: READBACK }));
      pass(0);
    }
    const kind = random.nextInt(100);
    if (kind < 62) {
      pass([1, 50, 300, 1_400][random.nextInt(4)] ?? 1);
      play();
    } else if (kind < 76) {
      pass([0, 1, 299, 300, 301, 2_000][random.nextInt(6)] ?? 0);
    } else if (kind < 90) {
      collect();
      const last = said.findLast(({ text }) => text === READBACK);
      const heardAt = last?.heardAt ?? null;
      key('1');
      if (h.flow.consents.length > counts.consents) {
        counts.consents += 1;
        const shown = `seed ${String(seed)}, step ${String(step)}:\n${trace.slice(-25).join('\n')}`;
        expect(heardAt, `never heard whole: ${shown}`).not.toBeNull();
        expect(h.scheduler.now() - (heardAt ?? 0), shown).toBeGreaterThanOrEqual(GUARD_MS);
      }
    } else if (kind < 93) {
      key((['7', '3', '#'] as const)[random.nextInt(3)] ?? '7');
    } else if (kind < 95) {
      // The call says something else, in words that are a part of the readback or are not.
      const text = [...PIECES, 'A made-up answer.'][random.nextInt(PIECES.length + 1)] ?? '';
      h.session.speech.say({ priority: 'answer', render: () => text });
      pass(0);
    } else if (faults && kind < 96) {
      // Speech is lost and nothing tells of it, or the platform refuses a line.
      if (chance(50)) cut();
      else hand({ type: 'error', description: 'made up' });
    } else {
      report(callerSpeaks('on'));
      for (const event of cut()) report(event);
      pass(random.nextInt(1_200));
      report(callerSpeaks('off'));
      if (chance(80)) hand(wordsFrame('yes'));
    }
    collect();
  }
  return counts;
}

describe('[T06] any call at all: a 1 sends only when the caller really heard the whole last reading', () => {
  const SEEDS = Array.from({ length: 12 }, (_, index) => 101 + index * 37);

  it('[T06] the walk finds out a tracker that takes any closing event for the end of the last line', () => {
    const credulous = ({ clock }: EventPlaybackTrackerDeps): PlaybackTracker => {
      const listeners = new Set<(id: UtteranceId) => void>();
      const finished = new Set<UtteranceId>();
      let last: UtteranceId | null = null;
      return {
        variant: 'event',
        utteranceSent: ({ id }) => {
          last = id;
        },
        observe: (message) => {
          if (message.type !== 'info' || message.fields.value !== 'off' || last === null) return;
          if (message.fields.name !== 'agentSpeaking' || clock.now() < START_MS) return;
          finished.add(last);
          for (const listener of listeners) listener(last);
        },
        answer: (id) => (finished.has(id) ? 'finished' : 'unknown'),
        onChange: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        observedShapes: () => [],
      };
    };
    expect(() => walk(101, false, buildWith(credulous))).toThrow(/never heard whole/u);
  });

  it.each(SEEDS)(
    '[T06] with every event in the order of live calls, and requests are sent (seed %i)',
    (seed) => {
      const { consents, cuts } = walk(seed, false);
      expect(consents).toBeGreaterThan(5);
      expect(cuts).toBeGreaterThan(20);
    },
  );

  it.each(SEEDS)('[T06] with events lost, repeated and out of order (seed %i)', (seed) => {
    const { consents, cuts } = walk(seed, true);
    expect(consents).toBeGreaterThan(0);
    expect(cuts).toBeGreaterThan(20);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Speech, pause and the withdraw offer
 * ------------------------------------------------------------------------------------------ */

describe('[T06] speech with the event tracker', () => {
  const PHRASES = ['yes', 'Yes, send it.', 'press one', 'one', 'confirm'];

  it.each(PHRASES)(
    '[T06] "%s" over the readback, in the guard window and after it sends nothing (EC-CONS-03, -09)',
    (phrase) => {
      const over = eventHarness();
      openReading(over);
      startPlaying(over, 1, READBACK);
      receive(over, callerSpeaks('on'), ...OLD_END.map(({ frame }) => frame));
      receive(over, wordsFrame(phrase, false));
      over.scheduler.advanceBy(800);
      receive(over, callerSpeaks('off'), wordsFrame(phrase));
      over.scheduler.advanceBy(HOLD_WAIT_MS);
      expectNothingSent(over, 'over the readback');
      expect(pendingOf(over)).toMatchObject({ state: 'reading', interruptions: 1 });

      const guard = eventHarness();
      openReading(guard);
      deliver(guard, CLEAN);
      guard.scheduler.advanceBy(100);
      receive(guard, callerSpeaks('on'), callerSpeaks('off'), wordsFrame(phrase));
      guard.scheduler.advanceBy(GUARD_MS);
      expectNothingSent(guard, 'in the guard window');
      expect(pendingOf(guard).state).toBe('reading');

      const armed = eventHarness();
      openReading(armed);
      deliver(armed, CLEAN);
      armed.scheduler.advanceBy(2_000);
      receive(armed, callerSpeaks('on'));
      armed.scheduler.advanceBy(700);
      receive(armed, callerSpeaks('off'), wordsFrame(phrase));
      armed.scheduler.advanceBy(HOLD_WAIT_MS);
      expectNothingSent(armed, 'after the readback');
      expect(pendingOf(armed).state).toBe('armed');
      // The words were never worked out: the first 1 sends nothing and has the readback read again,
      // and one after that reading sends (EC-CONS-25).
      const from = armed.port.messages.length;
      press(armed, '1');
      expect(armed.flow.gateKeys).toEqual(['held']);
      expectNothingSent(armed, 'the first 1 after the words');
      expect(armed.port.texts(from)).toEqual([NOT_COUNTED_LINES.draft, READBACK]);
      expect(pendingOf(armed).state).toBe('reading');
      hearOut(armed, from);
      expectOneSends(armed);
    },
  );

  /** A call paused by star, with a request made on the keypad and its readback just sent. */
  function openPaused(): Evented {
    const h = eventHarness();
    h.flow.onKey = pauseOnStar;
    h.session.start();
    press(h, '*');
    expect(h.session.paused()).toBe(true);
    h.session.gate.begin(draftRequest(h.scheduler, { readback: READBACK }));
    settle(h);
    return h;
  }

  it('[T06] in pause mode speech while the call speaks cuts nothing off: the reading plays on, and a fresh 1 after it sends', () => {
    const h = openPaused();
    const reading = readbackInFlight(h);
    const before = h.port.messages.length;
    startPlaying(h, 1, READBACK);
    receive(h, callerSpeaks('on'), wordsFrame('yes', false));
    h.scheduler.advanceBy(600);
    receive(h, callerSpeaks('off'), wordsFrame('yes'));
    expect(pendingOf(h)).toMatchObject({ utteranceId: reading, interruptions: 0 });
    deliver(h, CLEAN.slice(2));
    expectNothingSent(h, 'speech in pause mode');
    h.scheduler.advanceBy(GUARD_MS);
    expect(h.port.texts(before)).toEqual([]);
    expect(h.flow.speeches).toEqual([]);
    expectOneSends(h);
  });

  it('[T06] in pause mode a 1 while the call speaks still counts as early, and a 2 still cancels (EC-CONS-01, -10)', () => {
    for (const key of ['1', '2'] as const) {
      const h = openPaused();
      startPlaying(h, 1, READBACK);
      receive(h, callerSpeaks('on'), callerSpeaks('off'), wordsFrame('yes'));
      const before = h.port.messages.length;
      receive(h, keyFrame(key), ...OLD_END.map(({ frame }) => frame));
      expectNothingSent(h, `a ${key} over the reading`);
      if (key === '2') {
        expect(h.flow.reasons()).toEqual(['cancelled']);
        expect(h.session.gate.pending()).toBeNull();
      } else {
        expect(h.port.texts(before)).toEqual([UNCERTAIN_LINE, READBACK]);
        hearOut(h, before);
        expectOneSends(h);
      }
    }
  });

  it('[T06] an offer to withdraw follows the same rule: a 1 over it withdraws nothing, a fresh 1 after its end withdraws once (EC-CONS-19)', () => {
    const h = eventHarness();
    openConfirmation(h, (clock) => withdrawalRequest(clock, { readback: WITHDRAW_OFFER }));
    startPlaying(h, 1, WITHDRAW_OFFER);
    const before = h.port.messages.length;
    receive(h, keyFrame('1'), ...OLD_END.map(({ frame }) => frame));
    expectNothingSent(h, 'a 1 over the offer');
    hearOut(h, before);
    expectOneSends(h);
    expect(h.flow.consents[0]?.subject.kind).toBe('withdrawal');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The log
 * ------------------------------------------------------------------------------------------ */

/** What differs between two calls that take the same course. */
interface Contents {
  readonly readback: string;
  readonly line: string;
  readonly spoken: string;
  readonly strange: unknown;
  readonly name: string;
  readonly key: DtmfKey;
}

/** One whole call with the event tracker, and its log. */
function loggedCall({ readback, line, spoken, strange, name, key }: Contents): Evented {
  const h = eventHarness();
  h.flow.onKey = (_, session) => {
    session.speech.say({ priority: 'answer', render: () => line });
  };
  openReading(h, readback);
  const [first = '', second = ''] = sentencesOf(readback);
  const part = second.slice(0, 4);
  startPlaying(h, 1, readback);
  let before = h.port.messages.length;
  receive(h, keyFrame('1'), callSpeaks('off'), piecePlayed(part), cutOff(`${first} ${part}`));
  playOut(h, ...h.port.texts(before));
  h.scheduler.advanceBy(100);
  receive(h, callerSpeaks('on'), wordsFrame(spoken, false));
  h.scheduler.advanceBy(700);
  receive(h, callerSpeaks('off'), wordsFrame(spoken));
  before = h.port.messages.length;
  h.scheduler.advanceBy(QUIET_MS);
  startPlaying(h, 1, ...h.port.texts(before));
  receive(h, callSpeaks(strange), piecePlayed(strange), callerSpeaks(strange));
  receive(h, { type: 'info', name, value: strange }, { ...callSpeaks('off'), extra: strange });
  before = h.port.messages.length;
  receive(h, { type: 'error', description: spoken });
  press(h, key);
  playOut(h, ...h.port.texts(before));
  h.scheduler.advanceBy(GUARD_MS);
  // The words over the reading were never worked out, so the first 1 does not count.
  press(h, '1', '1');
  expect(h.flow.consents).toHaveLength(1);
  before = h.port.messages.length;
  press(h, key);
  playOut(h, ...h.port.texts(before));
  receive(h, callerSpeaks('on'), callerSpeaks('off'), wordsFrame(spoken));
  h.session.onClosed('socket');
  return h;
}

describe('[T15] the log of a call with the event tracker', () => {
  const ONE: Contents = {
    readback: 'Zebra readback, seven to six. Walrus question? Press the key.',
    line: 'Giraffe answer.',
    spoken: 'penguin words',
    strange: 'ostrich',
    name: 'flamingo',
    key: '3',
  };
  const OTHER: Contents = {
    readback: 'Ferret offer, four to nothing at all. Badger? Say when ready.',
    line: 'Otter reply, longer than the other.',
    spoken: 'hedgehog',
    strange: 'an iguana 4815',
    name: 'chameleon',
    key: '9',
  };

  it('[T15] holds no text, key, value or number of a message: only words of the server’s own', () => {
    const { log } = loggedCall(ONE);
    const text = log.textWithoutLoggerNumbers();
    expect(log.lines.length).toBeGreaterThan(5);
    expect(text).not.toMatch(/zebra|walrus|giraffe|penguin|ostrich|flamingo|readback,/iu);
    expect(text).not.toMatch(/\d/u);
    expect(text).toMatch(/playbackJudged/u);
  });

  it('[T15] is the same, but for the time, for two calls that take the same course with other words, values and keys', () => {
    const plain = (h: Evented): unknown[] =>
      h.log.records().map((record) => ({ ...record, time: null }));
    const one = plain(loggedCall(ONE));
    expect(one).toEqual(plain(loggedCall(OTHER)));
  });

  it('[T15] the shapes the tracker keeps hold field names alone', () => {
    const shapes = JSON.stringify(loggedCall(ONE).tracker.observedShapes());
    expect(shapes).not.toMatch(/zebra|walrus|giraffe|penguin|ostrich|"on"|"off"/iu);
  });
});

describe('[T06] the event tracker with the harness’s own readback', () => {
  it('[T06] the readback the other tests use is judged the same way', () => {
    const h = eventHarness();
    openReading(h, READBACK_A);
    playOut(h, READBACK_A);
    h.scheduler.advanceBy(GUARD_MS);
    expectOneSends(h);
  });
});
