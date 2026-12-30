import {
  CallHandleSchema,
  DraftIdSchema,
  RequestIdSchema,
  TurnIdSchema,
  VersionSchema,
} from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  INTERRUPTION_SIGNALS,
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationRequest,
  type ConfirmationSubject,
  type PlaybackAnswer,
  type PlaybackTracker,
  type Turn,
  type Utterance,
  type UtteranceId,
} from '../types.js';
import { createGate, type CallConsentGate } from './consent-gate.js';

/*
 * The consent gate when the platform reports an error right after a readback was sent
 * (docs/FEATURES.md, F08: "Speech that could not be sent is queued again."; docs/EDGE_CASES.md,
 * EC-CALL-16; docs/TEST_PLAN.md, T06 and T12). The readback is read again, once, as a new utterance.
 * Nothing about that makes consent easier: only the new reading can arm the confirmation, after its
 * own finish and its own guard window, and the count, the expiry, the target version and a hold stay
 * as they were.
 *
 * The stand-in speech queue holds every line until the test sends it, renders it only then, and lets
 * only a waiting line be taken back. As the real one does, it drops a line whose words cannot be
 * rendered. A test can have it send every line at once instead, inside `say`. An error names the
 * line sent last, as the call session does. The tracker says of a line what the test has it say,
 * with or without telling the gate. The gate's clock can run ahead of its timers.
 */

const GUARD_MS = 300;
const QUIET_MS = 1_500;
const LIFE_MS = 45_000;
const VERSION = VersionSchema.parse(5);

const READBACK = 'Ask the cashier to change two packets to one? Press 1 after the prompt.';
const WITHHELD = 'I cannot read your request back now. Nothing was sent. Press 7 to try again.';
const UNCERTAIN = 'Nothing was sent. I will read it again.';
const NOT_COUNTED = 'Nothing was sent yet.';
const TOO_EARLY = 'That came too early.';
const STOPPED = 'The message was interrupted three times, so nothing was sent.';

const DRAFT: ConfirmationSubject = { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') };
const WITHDRAWAL: ConfirmationSubject = {
  kind: 'withdrawal',
  requestId: RequestIdSchema.parse('request-a'),
};

/** What a tracker says of a line that was sent and of which nothing more is known. */
type Playing = Extract<PlaybackAnswer, 'not-finished' | 'unknown'>;
const PLAYING: readonly Playing[] = ['not-finished', 'unknown'];

interface Line {
  readonly id: UtteranceId;
  readonly utterance: Utterance;
  state: 'waiting' | 'rendering' | 'sent' | 'dropped' | 'cancelled';
  /** The words it was sent with. Null until then, and when it had none. */
  text: string | null;
}

interface Effect {
  readonly kind: 'consented' | ConfirmationEndReason;
  readonly confirmation: Confirmation;
  readonly at: number;
}

interface Fixture {
  readonly gate: CallConsentGate;
  readonly scheduler: FakeScheduler;
  readonly playing: Playing;
  readonly lines: Line[];
  readonly effects: Effect[];
  readonly errors: unknown[];
  /** What a reading renders to: empty while the bill cannot be checked. Null: rendering it throws. */
  readback: string | null;
  /** The words the request gives in place of a reading with no words. */
  withheld: string;
  /** Whether the queue renders and sends a line at once, inside `say`. */
  atOnce: boolean;
  /** How far the gate's clock is ahead of the timers: a timer that is due has not run yet. */
  clockAheadMs: number;
  /** The version of the target as it is now. */
  version: ConfirmationRequest['targetVersion'];
  begin(subject?: ConfirmationSubject): Confirmation;
  /** Takes the oldest waiting line and sends it, or drops it when it has no words. */
  sendNext(): Line | null;
  flush(): void;
  /** The words of every line sent, in order. */
  texts(): string[];
  waiting(): Line[];
  lastSent(): Line;
  current(): Confirmation;
  /** The line of the reading the pending confirmation waits on. */
  inFlight(): Line;
  /** The platform reports an error: the gate is told that the line sent last was refused. */
  error(): void;
  /** The tracker says this of a line from now on, and tells its listeners. */
  report(line: Line, answer: PlaybackAnswer): void;
  /** The same, but it tells nobody. */
  know(line: Line, answer: PlaybackAnswer): void;
  kinds(): Effect['kind'][];
}

function fixture(playing: Playing = 'not-finished'): Fixture {
  const scheduler = createFakeScheduler(1_000_000);
  const answers = new Map<UtteranceId, PlaybackAnswer>();
  const listeners = new Set<(id: UtteranceId) => void>();
  const tracker: PlaybackTracker = {
    variant: 'scripted',
    utteranceSent: () => undefined,
    observe: () => undefined,
    answer: (id) => answers.get(id) ?? playing,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    observedShapes: () => [],
  };
  const lines: Line[] = [];
  const effects: Effect[] = [];
  const errors: unknown[] = [];

  const send = (line: Line): void => {
    line.state = 'rendering';
    let text = '';
    try {
      text = line.utterance.render();
    } catch {
      // Dropped below, like a line with no words.
    }
    line.state = text.length === 0 ? 'dropped' : 'sent';
    if (line.state === 'sent') line.text = text;
  };

  const gate = createGate(
    {
      call: CallHandleSchema.parse('call-handle'),
      clock: { now: () => scheduler.now() + fx.clockAheadMs },
      scheduler,
      guardMs: GUARD_MS,
      quietMs: QUIET_MS,
      tracker,
      speech: {
        say(utterance: Utterance): UtteranceId {
          const id = `u${String(lines.length + 1)}` as UtteranceId;
          const line: Line = { id, utterance, state: 'waiting', text: null };
          lines.push(line);
          if (fx.atOnce) send(line);
          return id;
        },
        cancel(id: UtteranceId): boolean {
          const line = lines.find((item) => item.id === id);
          if (line?.state !== 'waiting') return false;
          line.state = 'cancelled';
          return true;
        },
      },
      prompts: {
        consentUncertain: () => UNCERTAIN,
        answerNotCounted: () => NOT_COUNTED,
        answerTooEarly: () => TOO_EARLY,
        readbackStopped: () => STOPPED,
      },
      effects: {
        consented: (confirmation) => {
          effects.push({ kind: 'consented', confirmation, at: scheduler.now() });
        },
        ended: (confirmation, reason) => {
          effects.push({ kind: reason, confirmation, at: scheduler.now() });
        },
      },
    },
    { reportError: (error) => errors.push(error) },
  );

  const fx: Fixture = {
    gate,
    scheduler,
    playing,
    lines,
    effects,
    errors,
    readback: READBACK,
    withheld: WITHHELD,
    atOnce: false,
    clockAheadMs: 0,
    version: VERSION,
    begin: (subject = DRAFT) =>
      gate.begin({
        subject,
        targetVersion: VERSION,
        currentTargetVersion: () => fx.version,
        readback: () => {
          if (fx.readback === null) throw new Error('no readback');
          return fx.readback;
        },
        readbackWithheld: () => fx.withheld,
        expiresAt: scheduler.now() + LIFE_MS,
      }),
    sendNext() {
      const line = lines.find((item) => item.state === 'waiting');
      if (line === undefined) return null;
      send(line);
      return line;
    },
    flush() {
      for (let taken = 0; fx.sendNext() !== null; taken += 1) {
        if (taken > 50) throw new Error('the queue never emptied');
      }
    },
    texts: () => lines.flatMap((line) => (line.text === null ? [] : [line.text])),
    waiting: () => lines.filter((line) => line.state === 'waiting'),
    lastSent() {
      const line = lines.findLast((item) => item.state === 'sent');
      if (line === undefined) throw new Error('nothing was sent');
      return line;
    },
    current() {
      const pending = gate.pending();
      if (pending === null) throw new Error('nothing pending');
      return pending;
    },
    inFlight() {
      const id = fx.current().utteranceId;
      const line = lines.find((item) => item.id === id);
      if (line === undefined) throw new Error('no reading in flight');
      return line;
    },
    error() {
      gate.refused(fx.lastSent().id);
    },
    report(line, answer) {
      answers.set(line.id, answer);
      for (const listener of listeners) listener(line.id);
    },
    know(line, answer) {
      answers.set(line.id, answer);
    },
    kinds: () => effects.map(({ kind }) => kind),
  };
  return fx;
}

/** A confirmation whose first reading was sent, and that reading. */
function opened(
  playing: Playing = 'not-finished',
  subject: ConfirmationSubject = DRAFT,
): { fx: Fixture; first: Line } {
  const fx = fixture(playing);
  fx.begin(subject);
  fx.flush();
  const first = fx.inFlight();
  expect(first).toMatchObject({ state: 'sent', text: READBACK });
  return { fx, first };
}

/** An error that has the reading in flight read again. The new reading still waits to be sent. */
function readAgain(fx: Fixture): Line {
  const refused = fx.inFlight();
  const before = fx.current();
  const queued = fx.lines.length;
  fx.error();
  expect(fx.lines, 'one line queued by the error, at once').toHaveLength(queued + 1);
  const again = fx.inFlight();
  expect(again.id, 'a new utterance').not.toBe(refused.id);
  expect(again.state).toBe('waiting');
  expect(fx.current(), 'nothing but the reading changed').toEqual({
    ...before,
    utteranceId: again.id,
  });
  return again;
}

/** An error that changes nothing: no line is queued or taken back, and the confirmation stays. */
function expectErrorIgnored(fx: Fixture, what: string): void {
  const before = fx.gate.pending();
  const states = fx.lines.map(({ id, state }) => ({ id, state }));
  fx.error();
  expect(fx.gate.pending(), `${what}: the confirmation`).toEqual(before);
  expect(
    fx.lines.map(({ id, state }) => ({ id, state })),
    `${what}: the lines`,
  ).toEqual(states);
}

/** The reading in flight finishes: it arms after its own guard window, not before, and 1 consents. */
function finishThenConsent(fx: Fixture): void {
  const reading = fx.inFlight();
  expect(reading, 'the reading in flight').toMatchObject({ state: 'sent', text: READBACK });
  fx.report(reading, 'finished');
  fx.scheduler.advanceBy(GUARD_MS - 1);
  expect(fx.current().state, 'inside its guard window').toBe('reading');
  fx.scheduler.advanceBy(1);
  expect(fx.current(), 'after its guard window').toMatchObject({
    state: 'armed',
    utteranceId: reading.id,
  });
  const ended = fx.effects.length;
  expect(fx.gate.key('1'), 'a fresh 1').toBe('consented');
  expect(fx.kinds().slice(ended)).toEqual(['consented']);
}

/** A 1 that sends nothing: with an unknowing tracker the gate says so and reads again. */
function expectOneSendsNothing(fx: Fixture, what: string): void {
  const effects = fx.effects.length;
  expect(fx.current().state, what).toBe('reading');
  const unsure = fx.playing === 'unknown' && fx.current().utteranceId !== null;
  expect(fx.gate.key('1'), what).toBe(unsure ? 'reprompted' : 'discarded');
  expect(fx.effects, what).toHaveLength(effects);
}

let turns = 0;
function currentTurn(): Turn {
  turns += 1;
  return {
    id: TurnIdSchema.parse(turns),
    signal: new AbortController().signal,
    isCurrent: () => true,
    act: (action) => {
      action();
      return true;
    },
  };
}

describe('[T12] consent gate: a refused reading is read again', () => {
  it.each(PLAYING)(
    '[T12] consent gate: an error after a reading (%s) has it read again at once without a key, in the words of that moment; the confirmation is the same one, with its state, count, version and expiry',
    (playing) => {
      const { fx } = opened(playing);
      fx.scheduler.advanceBy(4_000);
      readAgain(fx);
      fx.readback = 'Ask the cashier to change three packets to one? Press 1 after the prompt.';
      fx.flush();
      expect(fx.texts()).toEqual([READBACK, fx.readback]);
      fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS * 2);
      expect(fx.waiting(), 'and not a third time by itself').toEqual([]);
      expect(fx.effects).toEqual([]);
      expect(fx.errors).toEqual([]);
    },
  );

  it.each(PLAYING)(
    '[T12] consent gate: a reading (%s) said because of an error is not read again for an error, sent or not; it still arms when it is heard',
    (playing) => {
      const { fx } = opened(playing);
      const again = readAgain(fx);
      expectErrorIgnored(fx, 'a second error before the new reading is sent');
      expect(fx.sendNext()).toBe(again);
      expectErrorIgnored(fx, 'an error for the new reading');
      expectErrorIgnored(fx, 'one more');
      expect(fx.texts()).toEqual([READBACK, READBACK]);
      finishThenConsent(fx);
    },
  );

  /** Ways a later reading comes about that is no reading for an error. Each starts after one was. */
  const BROUGHT_ABOUT: readonly {
    by: string;
    playing: Playing;
    count: number;
    bring: (fx: Fixture) => void;
  }[] = [
    {
      by: 'a 7 once armed',
      playing: 'not-finished',
      count: 0,
      bring: (fx) => {
        fx.report(fx.inFlight(), 'finished');
        fx.scheduler.advanceBy(GUARD_MS);
        expect(fx.gate.key('7')).toBe('repeating');
      },
    },
    {
      by: 'an interruption',
      playing: 'not-finished',
      count: 1,
      bring: (fx) => {
        fx.gate.interrupted('utteranceEnded');
        fx.scheduler.advanceBy(QUIET_MS);
      },
    },
    {
      by: 'a key that cannot be told to come after the reading',
      playing: 'unknown',
      count: 0,
      bring: (fx) => {
        expect(fx.gate.key('1')).toBe('reprompted');
      },
    },
    {
      by: 'a 7 once the readings have stopped',
      playing: 'not-finished',
      count: MAX_INTERRUPTED_READBACKS,
      bring: (fx) => {
        for (let cut = 0; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
          fx.flush();
          fx.gate.interrupted('utteranceEnded');
          fx.scheduler.advanceBy(QUIET_MS);
        }
        fx.flush();
        expect(fx.lastSent().text).toBe(STOPPED);
        expect(fx.gate.key('7')).toBe('repeating');
      },
    },
  ];

  it.each(BROUGHT_ABOUT)(
    '[T12][T06] consent gate: a reading brought about by $by is read again for an error, once',
    ({ playing, bring, count }) => {
      const { fx } = opened(playing);
      readAgain(fx);
      fx.flush();
      bring(fx);
      fx.flush();
      expect(fx.lastSent()).toBe(fx.inFlight());
      readAgain(fx);
      fx.flush();
      expectErrorIgnored(fx, 'the error after that');
      expect(fx.current().interruptions).toBe(count);
      finishThenConsent(fx);
    },
  );

  it('[T12] consent gate: an error for the last reading before the limit has it read again and is no interruption; the next interruption is the third, and the stopped line is said once', () => {
    const { fx } = opened();
    for (let cut = 1; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
      fx.gate.interrupted('utteranceEnded');
      fx.scheduler.advanceBy(QUIET_MS);
      fx.flush();
    }
    readAgain(fx);
    fx.flush();
    expect(fx.current().interruptions).toBe(MAX_INTERRUPTED_READBACKS - 1);
    fx.gate.interrupted('utteranceEnded');
    fx.scheduler.advanceBy(QUIET_MS);
    fx.flush();
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(fx.waiting()).toEqual([]);
    expect(fx.texts()).toEqual([READBACK, READBACK, READBACK, READBACK, STOPPED]);
    expect(fx.current()).toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: MAX_INTERRUPTED_READBACKS,
    });
  });

  it('[T12] consent gate: a late report that the refused reading was cut off is no interruption of the new one', () => {
    const { fx, first } = opened();
    const again = readAgain(fx);
    fx.report(first, 'interrupted');
    expect(again.state).toBe('waiting');
    fx.flush();
    fx.report(first, 'interrupted');
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(fx.current()).toMatchObject({ utteranceId: again.id, interruptions: 0 });
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    finishThenConsent(fx);
  });

  it('[T12] consent gate: a 2 before the new reading is sent cancels, and the reading is never said', () => {
    const { fx } = opened();
    const again = readAgain(fx);
    expect(fx.gate.key('2')).toBe('cancelled');
    expect(again.state).toBe('cancelled');
    expectErrorIgnored(fx, 'an error after the 2');
    fx.scheduler.advanceBy(LIFE_MS);
    expect(fx.texts()).toEqual([READBACK]);
    expect(fx.kinds()).toEqual(['cancelled']);
  });
});

describe('[T12] consent gate: errors that have nothing read again', () => {
  it.each([undefined, ...INTERRUPTION_SIGNALS])(
    '[T12] consent gate: after an interruption (%s) an error does not bring the next reading forward: it comes as that wait ends, once',
    (signal) => {
      const { fx } = opened();
      const waitMs = signal === 'utteranceEnded' ? QUIET_MS : REPLAY_HOLD_LIMIT_MS;
      fx.gate.interrupted(signal);
      expectErrorIgnored(fx, 'as the wait starts');
      fx.scheduler.advanceBy(waitMs - 1);
      expectErrorIgnored(fx, 'just before it ends');
      expect(fx.waiting()).toEqual([]);
      fx.scheduler.advanceBy(1);
      expect(fx.waiting()).toEqual([fx.inFlight()]);
      fx.flush();
      expect(fx.texts()).toEqual([READBACK, READBACK]);
      expect(fx.current().interruptions).toBe(1);
    },
  );

  it.each(['finished', 'interrupted'] as const)(
    '[T12] consent gate: a reading the tracker knows as %s is left alone, also when the gate was not told',
    (answer) => {
      const { fx, first } = opened();
      fx.know(first, answer);
      expectErrorIgnored(fx, 'the error');
      // The control: what the tracker does not know is read again.
      fx.know(first, 'unknown');
      readAgain(fx);
    },
  );

  it('[T12][T06] consent gate: an ID the gate does not know, or the reading of a confirmation that was replaced, changes nothing; a 1 after the replaced reading was heard sends nothing', () => {
    const { fx, first } = opened();
    fx.gate.refused('nothing-of-the-gate' as UtteranceId);
    expect(fx.lines).toHaveLength(1);
    expect(fx.inFlight()).toBe(first);

    fx.begin(WITHDRAWAL);
    const next = fx.inFlight();
    // The line sent last is still the reading of the first confirmation.
    expectErrorIgnored(fx, 'the replaced reading');
    fx.report(first, 'finished');
    fx.scheduler.advanceBy(GUARD_MS);
    expectOneSendsNothing(fx, 'a 1 after the replaced reading');
    fx.flush();
    expect(fx.inFlight()).toBe(next);
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    finishThenConsent(fx);
    expect(fx.effects.at(-1)?.confirmation.subject).toEqual(WITHDRAWAL);
  });

  const OVER: readonly { how: string; kind: Effect['kind']; end: (fx: Fixture) => void }[] = [
    { how: 'consent', kind: 'consented', end: finishThenConsent },
    { how: 'a 2', kind: 'cancelled', end: (fx) => fx.gate.key('2') },
    { how: 'the pause', kind: 'paused', end: (fx) => fx.gate.end('paused') },
    { how: 'its expiry', kind: 'expired', end: (fx) => fx.scheduler.advanceBy(LIFE_MS) },
    { how: 'a call that is ending', kind: 'callEnded', end: (fx) => fx.gate.stop('ending') },
    { how: 'a call that is over', kind: 'callEnded', end: (fx) => fx.gate.stop('over') },
  ];

  it.each(OVER)(
    '[T12][T06] consent gate: once the confirmation has ended by $how, an error for its reading says nothing and ends nothing, and a 1 then sends nothing',
    ({ end, kind }) => {
      const { fx } = opened();
      end(fx);
      expect(fx.gate.pending()).toBeNull();
      expectErrorIgnored(fx, 'after the end');
      fx.scheduler.advanceBy(LIFE_MS);
      expect(fx.waiting()).toEqual([]);
      expect(fx.kinds()).toEqual([kind]);
      expect(fx.gate.key('1')).toBe('not-pending');
    },
  );
});

describe('[T06] consent gate: a refused reading can arm nothing', () => {
  const CASES = PLAYING.flatMap((playing) => [
    { playing, what: 'a request', subject: DRAFT },
    { playing, what: 'an offer to withdraw', subject: WITHDRAWAL },
  ]);

  it.each(CASES)(
    '[T06] consent gate: $what, refused ($playing) and then reported finished before the new reading is sent and again while it plays: each time a 1 sends nothing, and only the new reading arms, after its own guard window',
    ({ playing, subject }) => {
      const { fx, first } = opened(playing, subject);
      readAgain(fx);
      fx.report(first, 'finished');
      fx.scheduler.advanceBy(GUARD_MS);
      expectOneSendsNothing(fx, 'a 1 while the new reading waits to be sent');
      fx.flush();
      fx.report(first, 'finished');
      fx.scheduler.advanceBy(GUARD_MS);
      expectOneSendsNothing(fx, 'a 1 while the new reading plays');
      fx.flush();
      finishThenConsent(fx);
      expect(fx.effects.at(-1)?.confirmation).toMatchObject({ subject, targetVersion: VERSION });
      expect(fx.errors).toEqual([]);
    },
  );

  it('[T06] consent gate: the guard window of a reading that was taken back as finished and then refused does not run on into the new reading', () => {
    const { fx, first } = opened();
    fx.report(first, 'finished');
    fx.scheduler.advanceBy(GUARD_MS - 100);
    // The tracker is no longer sure, and the gate has not been told.
    fx.know(first, 'unknown');
    const again = readAgain(fx);
    fx.flush();
    fx.report(again, 'finished');
    fx.scheduler.advanceBy(100);
    expectOneSendsNothing(fx, 'a 1 where the guard window of the old reading ends');
    fx.scheduler.advanceBy(GUARD_MS - 101);
    expect(fx.current().state, 'just inside its own guard window').toBe('reading');
    fx.scheduler.advanceBy(1);
    expect(fx.current()).toMatchObject({ state: 'armed', utteranceId: again.id });
  });

  it('[T06] consent gate: an error inside the guard window changes nothing: a 1 there sends nothing, and the reading that was heard arms when that window ends', () => {
    const { fx, first } = opened();
    fx.report(first, 'finished');
    fx.scheduler.advanceBy(GUARD_MS - 1);
    expectErrorIgnored(fx, 'inside the guard window');
    expectOneSendsNothing(fx, 'a 1 inside the guard window');
    fx.scheduler.advanceBy(1);
    expect(fx.current()).toMatchObject({ state: 'armed', utteranceId: first.id });
    expect(fx.gate.key('1')).toBe('consented');
    expect(fx.texts()).toEqual([READBACK]);
  });

  it('[T06] consent gate: an error once armed changes nothing: the confirmation stays armed on the reading that was heard, and one 1 consents once', () => {
    const { fx, first } = opened();
    fx.report(first, 'finished');
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current().state).toBe('armed');
    expectErrorIgnored(fx, 'armed');
    expect(fx.gate.key('1')).toBe('consented');
    expectErrorIgnored(fx, 'consented');
    expect(fx.gate.key('1')).toBe('not-pending');
    expect(fx.kinds()).toEqual(['consented']);
  });

  it('[T06] consent gate: an interruption between the two readings loses the new one: neither can arm, whatever is reported of the first, and only the reading after the wait does', () => {
    const { fx, first } = opened();
    const again = readAgain(fx);
    fx.gate.interrupted('speaking');
    expect(again.state, 'the new reading is taken back').toBe('cancelled');
    expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 1 });
    fx.report(first, 'finished');
    fx.scheduler.advanceBy(GUARD_MS);
    expectOneSendsNothing(fx, 'a 1 in the wait');
    expectErrorIgnored(fx, 'an error in the wait');
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - GUARD_MS);
    fx.flush();
    fx.report(first, 'finished');
    fx.scheduler.advanceBy(GUARD_MS);
    expectOneSendsNothing(fx, 'a 1 while the third reading plays');
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    finishThenConsent(fx);
  });

  it('[T06] consent gate: a hold lasts across an error: a 1 after the new reading sends nothing and has the question read once more, and only a 1 after that reading was heard consents', () => {
    const { fx } = opened();
    fx.gate.heard(currentTurn());
    readAgain(fx);
    fx.flush();
    fx.report(fx.inFlight(), 'finished');
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current().state).toBe('armed');
    const said = fx.texts();
    expect(fx.gate.key('1')).toBe('held');
    expect(fx.gate.key('1')).toBe('discarded');
    fx.flush();
    expect(fx.texts()).toEqual([...said, NOT_COUNTED, READBACK]);
    expect(fx.current().state).toBe('reading');
    expectOneSendsNothing(fx, 'a 1 while the question is read once more');
    finishThenConsent(fx);
  });

  it('[T06] consent gate: the hold is still that of the same words after an error: once they are worked out, and not for others, the first 1 after the new reading consents', () => {
    for (const same of [true, false]) {
      const { fx } = opened();
      const turn = currentTurn();
      fx.gate.heard(turn);
      readAgain(fx);
      fx.flush();
      fx.gate.understood(same ? turn : currentTurn());
      fx.report(fx.inFlight(), 'finished');
      fx.scheduler.advanceBy(GUARD_MS);
      expect(fx.gate.key('1'), String(same)).toBe(same ? 'consented' : 'held');
    }
  });

  it('[T06] consent gate: a new reading does not move the expiry: a 1 at that moment sends nothing, also when the new reading was heard, and one not yet sent is never said', () => {
    const heard = opened().fx;
    const { expiresAt } = heard.current();
    heard.scheduler.advanceTo(expiresAt - GUARD_MS - 1);
    readAgain(heard);
    heard.flush();
    heard.report(heard.inFlight(), 'finished');
    heard.scheduler.advanceBy(GUARD_MS);
    expect(heard.current(), 'armed a millisecond before').toMatchObject({
      state: 'armed',
      expiresAt,
    });
    heard.scheduler.advanceBy(1);
    expect(heard.gate.key('1')).toBe('not-pending');
    expect(heard.effects).toMatchObject([{ kind: 'expired', at: expiresAt }]);

    const unsent = opened().fx;
    unsent.scheduler.advanceTo(expiresAt - 1);
    const again = readAgain(unsent);
    unsent.scheduler.advanceBy(1);
    expect(again.state).toBe('cancelled');
    expect(unsent.effects).toMatchObject([{ kind: 'expired', at: expiresAt }]);
    expect(unsent.gate.key('1')).toBe('not-pending');
  });

  it('[T06] consent gate: the new reading is bound to the version of the first: when the target changed in between, the 1 after it sends nothing', () => {
    const { fx } = opened();
    fx.version = VersionSchema.parse(6);
    readAgain(fx);
    fx.flush();
    fx.report(fx.inFlight(), 'finished');
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current()).toMatchObject({ state: 'armed', targetVersion: VERSION });
    expect(fx.gate.key('1')).toBe('stale');
    expect(fx.kinds()).toEqual(['targetChanged']);
  });

  it('[T06] consent gate: when the bill can no longer be checked as the new reading is sent, nothing arms on the words in its place nor on the first reading; 7 reads the request once it can', () => {
    const { fx, first } = opened();
    const again = readAgain(fx);
    fx.readback = '';
    fx.flush();
    expect(fx.texts()).toEqual([READBACK, WITHHELD]);
    fx.report(first, 'finished');
    fx.report(again, 'finished');
    fx.scheduler.advanceBy(GUARD_MS);
    expectOneSendsNothing(fx, 'a 1 after the words in its place');
    expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 0 });
    fx.readback = READBACK;
    expect(fx.gate.key('7')).toBe('repeating');
    fx.flush();
    finishThenConsent(fx);
  });

  it.each(PLAYING)(
    '[T06] consent gate: when rendering the new reading throws (%s), nothing is said, the gate goes on waiting for that reading, and a 1 sends nothing, also after the first reading is reported finished; the next reading arms',
    (playing) => {
      const { fx, first } = opened(playing);
      const again = readAgain(fx);
      const before = fx.current();
      fx.readback = null;
      fx.flush();
      expect(again.state).toBe('dropped');
      expect(fx.texts()).toEqual([READBACK]);
      expect(fx.current(), 'it still waits for the new reading').toEqual(before);
      expectErrorIgnored(fx, 'one more error for the first reading');
      fx.report(first, 'finished');
      fx.scheduler.advanceBy(GUARD_MS);
      expect(fx.current()).toEqual(before);

      fx.readback = READBACK;
      expectOneSendsNothing(fx, 'a 1 after the reading that failed');
      // An unknowing tracker has the 1 itself bring the next reading; otherwise the caller speaks.
      if (playing === 'not-finished') {
        expect(fx.waiting()).toEqual([]);
        fx.gate.interrupted('utteranceEnded');
        fx.scheduler.advanceBy(QUIET_MS);
      }
      fx.flush();
      expect(fx.texts()).toEqual(
        playing === 'unknown' ? [READBACK, UNCERTAIN, READBACK] : [READBACK, READBACK],
      );
      finishThenConsent(fx);
      expect(fx.errors).toEqual([]);
    },
  );

  it.each(PLAYING)(
    '[T06] consent gate: when the new reading has no words and the request gives none in its place (%s), nothing is said and no reading is in flight: a 1 sends nothing, also after the first reading is reported finished; 7 reads the request once it can',
    (playing) => {
      const { fx, first } = opened(playing);
      const again = readAgain(fx);
      const before = fx.current();
      fx.readback = '';
      fx.withheld = '';
      fx.flush();
      expect(again.state).toBe('dropped');
      expect(fx.texts()).toEqual([READBACK]);
      expect(fx.current()).toEqual({ ...before, utteranceId: null });
      expectErrorIgnored(fx, 'one more error for the first reading');
      fx.report(first, 'finished');
      fx.report(again, 'finished');
      fx.scheduler.advanceBy(GUARD_MS);
      expectOneSendsNothing(fx, 'a 1 after nothing was said');
      fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      expect(fx.waiting(), 'nothing comes by itself').toEqual([]);

      fx.readback = READBACK;
      expect(fx.gate.key('7')).toBe('repeating');
      fx.flush();
      expect(fx.texts()).toEqual([READBACK, READBACK]);
      finishThenConsent(fx);
    },
  );

  it.each(PLAYING)(
    '[T06] consent gate: with a queue that sends a line as it is given (%s), the new reading is the one in flight: the first one reported finished late arms nothing, a 1 then sends nothing, and the new one arms after its own guard window',
    (playing) => {
      const start = (): { fx: Fixture; first: Line; again: Line } => {
        const fx = fixture(playing);
        fx.atOnce = true;
        fx.begin();
        const first = fx.inFlight();
        const before = fx.current();
        fx.error();
        expect(fx.texts(), 'read again inside the error').toEqual([READBACK, READBACK]);
        const again = fx.lastSent();
        expect(again).not.toBe(first);
        expect(fx.current()).toEqual({ ...before, utteranceId: again.id });
        expectErrorIgnored(fx, 'an error for the new reading');
        fx.report(first, 'finished');
        fx.scheduler.advanceBy(GUARD_MS);
        expect(fx.current()).toEqual({ ...before, utteranceId: again.id });
        return { fx, first, again };
      };
      const pressed = start();
      expectOneSendsNothing(pressed.fx, 'a 1 after the first reading finished late');
      finishThenConsent(pressed.fx);

      const heard = start();
      finishThenConsent(heard.fx);
      expect(heard.fx.effects.at(-1)?.confirmation.utteranceId).toBe(heard.again.id);
    },
  );
});

/*
 * The gate's two other lines that can be the last one sent. They are speech that could not be sent as
 * well: each is said again once, and is no reading.
 */
describe('[T12] consent gate: a refused line that is no reading is said again', () => {
  function stopped(): Fixture {
    const { fx } = opened();
    for (let cut = 0; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
      fx.gate.interrupted('utteranceEnded');
      fx.scheduler.advanceBy(QUIET_MS);
      fx.flush();
    }
    return fx;
  }
  function withheld(): Fixture {
    const fx = fixture();
    fx.readback = '';
    fx.begin();
    fx.flush();
    return fx;
  }
  const LINES = [
    { line: 'the line that the readings have stopped', words: STOPPED, open: stopped },
    { line: 'the words in place of a reading', words: WITHHELD, open: withheld },
  ];

  it.each(LINES)(
    '[T12] consent gate: $line: once more, not a third time, with the confirmation as it was',
    ({ words, open }) => {
      const fx = open();
      const before = fx.current();
      const said = fx.texts();
      expect(said.at(-1)).toBe(words);
      expect(before).toMatchObject({ state: 'reading', utteranceId: null });
      fx.error();
      expect(fx.waiting()).toHaveLength(1);
      fx.flush();
      expect(fx.texts()).toEqual([...said, words]);
      expect(fx.current()).toEqual(before);
      expectErrorIgnored(fx, 'the error after that');
      fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      expect(fx.waiting()).toEqual([]);
    },
  );

  it.each(LINES)(
    '[T06] consent gate: $line: nothing arms on it, said once or twice, and a 1 sends nothing; 7 reads the request again, and that reading arms',
    ({ open }) => {
      const fx = open();
      const once = fx.lastSent();
      fx.error();
      fx.flush();
      const twice = fx.lastSent();
      expect(twice).not.toBe(once);
      for (const line of [once, twice]) {
        fx.report(line, 'finished');
        fx.scheduler.advanceBy(GUARD_MS);
        expectOneSendsNothing(fx, 'a 1 after the line');
      }
      fx.readback = READBACK;
      expect(fx.gate.key('7')).toBe('repeating');
      fx.flush();
      finishThenConsent(fx);
    },
  );

  it.each(LINES)(
    '[T12] consent gate: $line: a 7 or a 2 before it is said again takes it back',
    ({ open }) => {
      for (const key of ['7', '2'] as const) {
        const fx = open();
        const said = fx.texts();
        fx.error();
        const [copy] = fx.waiting();
        fx.readback = READBACK;
        fx.gate.key(key);
        expect(copy?.state, key).toBe('cancelled');
        fx.flush();
        expect(fx.texts(), key).toEqual(key === '7' ? [...said, READBACK] : said);
      }
    },
  );

  /**
   * The caller speaks after the line, and it is refused while the wait after that runs: nothing is
   * said or changed by the error, nor up to the last millisecond of the wait. Then one line comes,
   * and is sent. A 1 at each of these moments sends nothing.
   */
  function refusedInTheWait(fx: Fixture): void {
    const said = fx.texts();
    const before = fx.current();
    fx.gate.interrupted('speaking');
    fx.scheduler.advanceBy(1_000);
    expectErrorIgnored(fx, 'an error in the wait');
    expectOneSendsNothing(fx, 'a 1 after the error');
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1_001);
    expect(fx.waiting(), 'a millisecond before the wait ends').toEqual([]);
    expectOneSendsNothing(fx, 'a 1 just before the wait ends');
    expect(fx.current()).toEqual(before);
    expect(fx.texts()).toEqual(said);
    fx.scheduler.advanceBy(1);
    expect(fx.waiting(), 'as the wait ends').toHaveLength(1);
    expectOneSendsNothing(fx, 'a 1 before that line is sent');
    fx.flush();
    expectOneSendsNothing(fx, 'a 1 while that line plays');
    const { state, interruptions, expiresAt } = before;
    expect(fx.current()).toMatchObject({ state, interruptions, expiresAt });
  }

  it('[T12][T06] consent gate: the line that the readings have stopped, refused while the wait after caller speech runs: said again once as that wait ends, not a third time after one more error and one more wait; a 1 sends nothing at any of these moments', () => {
    const fx = stopped();
    const said = fx.texts();
    refusedInTheWait(fx);
    expect(fx.texts()).toEqual([...said, STOPPED]);
    expect(fx.current().utteranceId).toBeNull();

    expectErrorIgnored(fx, 'an error for the line said again');
    fx.gate.interrupted('speaking');
    expectErrorIgnored(fx, 'one more in the next wait');
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(fx.waiting()).toEqual([]);
    fx.report(fx.lastSent(), 'finished');
    fx.scheduler.advanceBy(GUARD_MS);
    expectOneSendsNothing(fx, 'a 1 after all of it');
    expect(fx.texts()).toEqual([...said, STOPPED]);
  });

  it.each([
    { bill: 'can be checked again', readback: READBACK, then: READBACK },
    { bill: 'still cannot be checked', readback: '', then: WITHHELD },
  ])(
    '[T12][T06] consent gate: the words in place of a reading, refused while the wait after caller speech runs: the reading is tried again as that wait ends, once, and when the bill $bill the caller hears "$then"; a 1 sends nothing at any of these moments',
    ({ readback, then }) => {
      const fx = withheld();
      fx.readback = readback;
      refusedInTheWait(fx);
      expect(fx.texts()).toEqual([WITHHELD, then]);
      fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      expect(fx.waiting()).toEqual([]);
      if (then === READBACK) {
        finishThenConsent(fx);
        return;
      }
      fx.report(fx.lastSent(), 'finished');
      fx.scheduler.advanceBy(GUARD_MS);
      expectOneSendsNothing(fx, 'a 1 after the words in its place');
    },
  );

  it('[T12] consent gate: the words in place of a reading that was itself read for an error are not said again for one; those in place of a reading a 7 asked for are, once', () => {
    const { fx } = opened();
    readAgain(fx);
    fx.readback = '';
    fx.flush();
    expect(fx.texts()).toEqual([READBACK, WITHHELD]);
    expectErrorIgnored(fx, 'an error for the words in place of the second reading');

    expect(fx.gate.key('7')).toBe('repeating');
    fx.flush();
    fx.error();
    fx.flush();
    expect(fx.texts()).toEqual([READBACK, WITHHELD, WITHHELD, WITHHELD]);
    expectErrorIgnored(fx, 'the error after that');
  });

  it.each(
    LINES.flatMap((item) => (['finished', 'interrupted'] as const).map((as) => ({ ...item, as }))),
  )(
    '[T12] consent gate: $line, known to the tracker as $as before the error: it is not said again, then or later',
    ({ open, words, as }) => {
      const fx = open();
      const said = fx.texts();
      expect(said.at(-1)).toBe(words);
      fx.know(fx.lastSent(), as);
      expectErrorIgnored(fx, 'the error');
      fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      expect(fx.waiting()).toEqual([]);
      expect(fx.texts()).toEqual(said);
      // The control: what the tracker does not know is said again.
      fx.know(fx.lastSent(), 'unknown');
      fx.error();
      fx.flush();
      expect(fx.texts()).toEqual([...said, words]);
    },
  );

  it.each(['finished', 'interrupted'] as const)(
    '[T12] consent gate: the line that the readings have stopped, known to the tracker as %s before an error in the wait after caller speech: it is not said again as that wait ends',
    (answer) => {
      const fx = stopped();
      const said = fx.texts();
      fx.know(fx.lastSent(), answer);
      fx.gate.interrupted('speaking');
      expectErrorIgnored(fx, 'an error in the wait');
      fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      expect(fx.waiting()).toEqual([]);
      expect(fx.texts()).toEqual(said);
    },
  );

  it.each([{ line: 'the readback', open: () => opened().fx }, ...LINES])(
    '[T12][T06] consent gate: $line, refused when the clock has reached the expiry and its timer has not run yet: nothing is said again, a 1 sends nothing, and the confirmation expires once',
    ({ open }) => {
      for (const press of [false, true]) {
        const fx = open();
        const said = fx.texts();
        fx.scheduler.advanceTo(fx.current().expiresAt - 1);
        fx.clockAheadMs = 1;
        expect(fx.effects, 'the timer has not run').toEqual([]);
        expectErrorIgnored(fx, 'an error at the expiry');
        if (press) expect(fx.gate.key('1')).toBe('not-pending');
        fx.scheduler.advanceBy(1);
        expect(fx.kinds()).toEqual(['expired']);
        fx.flush();
        expect(fx.texts()).toEqual(said);
      }
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Seeded walks
 * ------------------------------------------------------------------------------------------ */

/** A small deterministic generator, so that a failing walk can be run again from its seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

const WALK_SEEDS: readonly number[] = [1, 7, 42, 99, 777, 2_024, 4_242, 8_080, 31_337, 65_535];
const WALK_STEPS = 1_500;
const TIME_STEPS: readonly number[] = [
  1,
  GUARD_MS - 1,
  GUARD_MS,
  QUIET_MS,
  REPLAY_HOLD_LIMIT_MS,
  LIFE_MS / 3,
];

/** How often a walk met what it checks. */
interface Coverage {
  consents: number;
  readAgain: number;
  /** Errors for a reading that was itself said because of one. */
  refusedTwice: number;
  /** Refused readings that were reported finished later. */
  lateFinishes: number;
  /** A 1 on a confirmation that was armed and held. */
  held: number;
}

/**
 * One walk over keys, caller signals, words said and worked out, sends, readings with and without
 * words, errors, tracker reports about any line sent (told to the gate or not) and time.
 *
 * After every step: the gate is armed only on a reading that was sent with words, was never refused,
 * and was finished for a whole guard window; a held confirmation does not consent; and an error has
 * exactly the reading in flight read again when it was sent last, is not known as finished or cut off
 * and was not itself said because of an error, and changes nothing else of the confirmation.
 */
function walk(playing: Playing, seed: number, seen: Coverage): void {
  const random = seeded(seed);
  const pick = <T>(items: readonly T[]): T => {
    const index = Math.floor(random() * items.length);
    if (index >= items.length) throw new Error('nothing to pick from');
    // `undefined` is one of the signals to pick from, so the item is not checked.
    return items[index] as T;
  };
  const fx = fixture(playing);
  fx.begin();
  const answers = new Map<UtteranceId, PlaybackAnswer>();
  const finishedAt = new Map<UtteranceId, number>();
  const refused = new Set<UtteranceId>();
  const forAnError = new Set<UtteranceId>();
  const checked = new Set<string>();
  let hold: Turn | null = null;

  const checkArmed = (armed: Confirmation, where: string): void => {
    const id = armed.utteranceId;
    if (id === null) throw new Error(`${where}: armed on no reading`);
    // What the tracker says once armed changes nothing before a key: each is checked when first seen.
    if (checked.has(`${armed.id} ${id}`)) return;
    checked.add(`${armed.id} ${id}`);
    expect(refused.has(id), `${where}: armed on a refused reading`).toBe(false);
    expect(fx.lines.find((line) => line.id === id)?.text, `${where}: armed on`).toBe(READBACK);
    const since = fx.scheduler.now() - (finishedAt.get(id) ?? Number.POSITIVE_INFINITY);
    expect(since, `${where}: time since its finish`).toBeGreaterThanOrEqual(GUARD_MS);
  };

  const pressKey = (where: string): void => {
    const roll = random();
    const key = roll < 0.6 ? '1' : roll < 0.8 ? '7' : roll < 0.83 ? '2' : pick(['3', '#', '*']);
    const result = fx.gate.key(key as Parameters<CallConsentGate['key']>[0]);
    if (key === '1' && hold !== null) {
      expect(result, `${where}: a 1 while held`).not.toBe('consented');
      if (result === 'held') seen.held += 1;
      hold = null;
    }
    if (result === 'repeating' || result === 'reprompted') hold = null;
    if (result === 'consented') seen.consents += 1;
  };

  const platformError = (where: string): void => {
    const last = fx.lines.findLast((line) => line.state === 'sent');
    if (last === undefined) return;
    const before = fx.gate.pending();
    const queued = fx.lines.length;
    const answer = answers.get(last.id) ?? playing;
    const concerned =
      before?.state === 'reading' &&
      before.utteranceId === last.id &&
      (answer === 'unknown' || answer === 'not-finished');
    fx.gate.refused(last.id);
    const added = fx.lines.slice(queued);
    if (before !== null && concerned && !forAnError.has(last.id)) {
      expect(added, `${where}: lines queued by the error`).toHaveLength(1);
      const id = fx.current().utteranceId;
      expect(id, `${where}: the new reading`).toBe(added[0]?.id);
      expect(fx.current(), where).toEqual({ ...before, utteranceId: id });
      refused.add(last.id);
      if (id !== null) forAnError.add(id);
      seen.readAgain += 1;
      return;
    }
    if (concerned) seen.refusedTwice += 1;
    expect(fx.gate.pending(), `${where}: after an error for nothing in flight`).toEqual(before);
    // The gate's other lines are said again too, once: never one that was said because of an error.
    const once = last.text === READBACK || forAnError.has(last.id);
    expect(added.length, `${where}: lines queued`).toBeLessThanOrEqual(once ? 0 : 1);
    for (const { id } of added) forAnError.add(id);
  };

  const trackerReports = (): void => {
    const sent = fx.lines.filter((line) => line.state === 'sent');
    if (sent.length === 0) return;
    const roll = random();
    const late = sent.filter((line) => refused.has(line.id));
    const awaited = sent.find((line) => line.id === fx.gate.pending()?.utteranceId);
    const line =
      roll < 0.55 && awaited !== undefined
        ? awaited
        : roll < 0.85 && late.length > 0
          ? (late.at(-1) ?? pick(sent))
          : pick(sent.slice(-4));
    const answer: PlaybackAnswer =
      random() < 0.75 ? 'finished' : pick(['interrupted', 'unknown', 'not-finished'] as const);
    answers.set(line.id, answer);
    if (answer !== 'finished') finishedAt.delete(line.id);
    else if (!finishedAt.has(line.id)) finishedAt.set(line.id, fx.scheduler.now());
    if (answer === 'finished' && refused.has(line.id)) seen.lateFinishes += 1;
    if (random() < 0.9) fx.report(line, answer);
    else fx.know(line, answer);
    if (random() < 0.5) fx.scheduler.advanceBy(GUARD_MS);
  };

  for (let step = 0; step < WALK_STEPS; step += 1) {
    const where = `${playing}, seed ${String(seed)}, step ${String(step)}`;
    const effects = fx.effects.length;
    const roll = random();
    if (roll < 0.16) pressKey(where);
    else if (roll < 0.22) fx.gate.interrupted(pick([undefined, ...INTERRUPTION_SIGNALS]));
    else if (roll < 0.26) {
      hold = currentTurn();
      fx.gate.heard(hold);
    } else if (roll < 0.29 && hold !== null) {
      fx.gate.understood(hold);
      hold = null;
    } else if (roll < 0.51) fx.sendNext();
    else if (roll < 0.54) fx.readback = random() < 0.7 ? READBACK : '';
    else if (roll < 0.68) platformError(where);
    else if (roll < 0.88) trackerReports();
    else fx.scheduler.advanceBy(pick(TIME_STEPS));

    expect(fx.effects.length - effects, `${where}: ended or consented`).toBeLessThanOrEqual(1);
    const pending = fx.gate.pending();
    const consent = fx.effects.slice(effects).find(({ kind }) => kind === 'consented');
    if (consent !== undefined) checkArmed(consent.confirmation, `${where}, consent`);
    if (pending?.state === 'armed') checkArmed(pending, where);
    if (pending === null) {
      hold = null;
      fx.begin();
    }
  }
  expect(fx.errors, `seed ${String(seed)}: errors in timers`).toEqual([]);
}

describe('[T06] consent gate: seeded walks with platform errors', () => {
  it.each(PLAYING)(
    `[T06] consent gate: with lines that are %s until reported, seeds ${WALK_SEEDS.join(', ')}: no order of messages, keys and timers arms on a refused reading, consents while held or reads twice for an error`,
    (playing) => {
      const seen: Coverage = {
        consents: 0,
        readAgain: 0,
        refusedTwice: 0,
        lateFinishes: 0,
        held: 0,
      };
      for (const seed of WALK_SEEDS) walk(playing, seed, seen);
      for (const [what, times] of Object.entries(seen)) {
        expect(times, `how often: ${what}`).toBeGreaterThan(5);
      }
    },
  );
});
