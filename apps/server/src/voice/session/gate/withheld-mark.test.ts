import {
  CallHandleSchema,
  DraftIdSchema,
  RequestIdSchema,
  VersionSchema,
} from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import { DTMF_KEYS, type DtmfKey } from '../../twilio/types.js';
import {
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
} from '../playback/index.js';
import {
  INTERRUPTION_SIGNALS,
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationRequest,
  type InterruptionSignal,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type Utterance,
  type UtteranceId,
} from '../types.js';
import { createGate, type CallConsentGate } from './consent-gate.js';

/*
 * The consent gate after a reading that rendered to no words (docs/TEST_PLAN.md, T06;
 * docs/TRD.md, section 9.4; docs/FEATURES.md, section 6.5).
 *
 * While the bill cannot be checked, a reading of the request renders to no words: the queue sends
 * the request's own words in its place, the gate has no reading in flight, and the caller has
 * heard nothing of the request. From then on, until a reading of the same confirmation renders
 * with words, nothing the caller does over a reading counts as an interrupted readback, because
 * no readback was heard:
 * - a reading queued by the end of the wait after caller speech, by a 7 or by a re-prompt, and
 *   lost to caller input before it was sent, leaves the count where it was, and the wait for the
 *   next reading starts as it would for any loss;
 * - the end of that wait tries the reading again at any count, and 7 reads it again while no
 *   reading is in flight; 2 cancels, the star key is left to the call, and every other digit,
 *   1 included, does nothing;
 * - so the stopped line is never said in that time.
 * Once a reading renders with words and is sent, interruptions count as always. Nothing else
 * changes: arming still needs a reading sent with words that the tracker reported finished, plus
 * the guard window; and a confirmation whose readings always have words counts a reading lost
 * before it was sent, as it always has.
 *
 * The stand-in speech queue works as the real one does: lines wait in the order they were queued,
 * the test sends them one at a time, a line is rendered only when it is sent, a line that renders
 * to no words is dropped, a sent line is reported to the tracker, and only a line still waiting
 * can be taken back.
 */

const GUARD_MS = 300;
const QUIET_MS = 1_500;
/** The wait after `speaking`, or after no signal: the hold limit, or the quiet window if longer. */
const HOLD_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);
const LIFE_MS = 45_000;
const VERSION = VersionSchema.parse(5);

const READBACK = 'Ask the cashier to change two packets to one? Press 1 after the prompt.';
/** The words a request gives to say in place of a reading that renders to no words. */
const WITHHELD = 'I cannot read your request back now. Nothing was sent. Press 7 to try again.';
const UNCERTAIN = 'Nothing was sent. I will read it again.';
const STOPPED = 'The message was interrupted three times, so nothing was sent.';

type Tracking = 'scripted' | 'event' | 'fail-closed';

const TRACKINGS: readonly Tracking[] = ['scripted', 'event', 'fail-closed'];

/** Trackers that cannot tell whether a reading finished: a key then re-prompts. */
const UNKNOWING: readonly Tracking[] = ['event', 'fail-closed'];

/** Each caller signal, and none. */
const SIGNALS: readonly (InterruptionSignal | undefined)[] = [undefined, ...INTERRUPTION_SIGNALS];

const SIGNAL_CASES = SIGNALS.map((signal) => ({ name: signal ?? 'no signal', signal }));

/** How long the wait for the next reading is after a signal. */
const waitAfter = (signal: InterruptionSignal | undefined): number =>
  signal === 'utteranceEnded' ? QUIET_MS : HOLD_MS;

/** One utterance the gate queued, as the stand-in queue holds it. */
interface Line {
  readonly id: UtteranceId;
  readonly utterance: Utterance;
  /**
   * `waiting` until the queue takes it; `rendering` while it renders; `sent` once its words went
   * out; `dropped` when it rendered to no words; `cancelled` when it was taken back unsent.
   */
  state: 'waiting' | 'rendering' | 'sent' | 'dropped' | 'cancelled';
  /** The words it rendered to when the queue took it: empty when dropped, null until then. */
  text: string | null;
}

interface Effect {
  readonly kind: 'consented' | 'ended';
  readonly confirmation: Confirmation;
  readonly reason: ConfirmationEndReason | null;
  /** The clock when the effect was reported. */
  readonly at: number;
}

interface Fixture {
  readonly gate: CallConsentGate;
  readonly scheduler: FakeScheduler;
  readonly tracking: Tracking;
  /** Every utterance the gate queued, in the order it queued them. */
  readonly lines: Line[];
  readonly effects: Effect[];
  readonly errors: unknown[];
  /** What the readback renders to when the queue takes it: empty while the bill cannot be checked. */
  readback: string;
  /** A request that gives no words for a reading that renders to no words. */
  readonly request: (overrides?: Partial<ConfirmationRequest>) => ConfirmationRequest;
  /** A request that gives `WITHHELD` for a reading that renders to no words. */
  readonly withholding: (overrides?: Partial<ConfirmationRequest>) => ConfirmationRequest;
  /** Takes the oldest waiting line, renders it, and sends it or drops it. Null when none waits. */
  readonly sendNext: () => Line | null;
  /** Sends every waiting line, oldest first. */
  readonly flush: () => void;
  /** The texts sent, in order. */
  readonly texts: () => string[];
  /** The pending confirmation; fails the test when none is pending. */
  readonly current: () => Confirmation;
  /** The line of the reading the pending confirmation waits on; fails when none is in flight. */
  readonly inFlight: () => Line;
  /** The scripted tracker says a sent utterance finished playing. */
  readonly finish: (id: UtteranceId) => void;
  /** The scripted tracker says a sent utterance was cut off. */
  readonly cutOff: (id: UtteranceId) => void;
}

/** The most lines one flush sends before the test calls the queue stuck. */
const MAX_FLUSHED = 100;

function fixture(tracking: Tracking = 'scripted'): Fixture {
  const scheduler = createFakeScheduler(1_000_000);
  const tracker: PlaybackTracker =
    tracking === 'fail-closed'
      ? createFailClosedPlaybackTracker()
      : tracking === 'event'
        ? createEventPlaybackTracker({
            clock: scheduler,
            logger: createLogger({ destination: createLineCapture().destination }),
          })
        : createScriptedPlaybackTracker();
  const lines: Line[] = [];
  const effects: Effect[] = [];
  const errors: unknown[] = [];
  let count = 0;

  const gate = createGate(
    {
      call: CallHandleSchema.parse('call-handle'),
      clock: scheduler,
      scheduler,
      guardMs: GUARD_MS,
      quietMs: QUIET_MS,
      tracker,
      speech: {
        say(utterance: Utterance): UtteranceId {
          count += 1;
          const id = `u${String(count)}` as UtteranceId;
          lines.push({ id, utterance, state: 'waiting', text: null });
          return id;
        },
        cancel(id: UtteranceId): boolean {
          // Only a line still waiting can be taken back: not one being rendered or sent.
          const line = lines.find((item) => item.id === id);
          if (line?.state !== 'waiting') return false;
          line.state = 'cancelled';
          return true;
        },
      },
      prompts: {
        consentUncertain: () => UNCERTAIN,
        answerNotCounted: () => 'Nothing was sent yet.',
        answerTooEarly: () => 'That came too early.',
        readbackStopped: () => STOPPED,
      },
      effects: {
        consented: (confirmation) => {
          effects.push({ kind: 'consented', confirmation, reason: null, at: scheduler.now() });
        },
        ended: (confirmation, reason) => {
          effects.push({ kind: 'ended', confirmation, reason, at: scheduler.now() });
        },
      },
    },
    { reportError: (error) => errors.push(error) },
  );

  const sendNext = (): Line | null => {
    const line = lines.find((item) => item.state === 'waiting');
    if (line === undefined) return null;
    line.state = 'rendering';
    const text = line.utterance.render();
    if (text.length === 0) {
      line.state = 'dropped';
      line.text = '';
      return line;
    }
    line.state = 'sent';
    line.text = text;
    tracker.utteranceSent({
      id: line.id,
      priority: line.utterance.priority,
      text,
      sentAt: scheduler.now(),
    });
    return line;
  };

  const fx: Fixture = {
    gate,
    scheduler,
    tracking,
    lines,
    effects,
    errors,
    readback: READBACK,
    request: (overrides = {}) => ({
      subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
      targetVersion: VERSION,
      currentTargetVersion: () => VERSION,
      readback: () => fx.readback,
      expiresAt: scheduler.now() + LIFE_MS,
      ...overrides,
    }),
    withholding: (overrides = {}) => fx.request({ ...overrides, readbackWithheld: () => WITHHELD }),
    sendNext,
    flush() {
      for (let taken = 0; sendNext() !== null; taken += 1) {
        if (taken >= MAX_FLUSHED) throw new Error('the queue never emptied');
      }
    },
    texts: () => lines.filter((line) => line.state === 'sent').map((line) => line.text ?? ''),
    current() {
      const pending = gate.pending();
      if (pending === null) throw new Error('nothing pending');
      return pending;
    },
    inFlight() {
      const id = fx.current().utteranceId;
      expect(id, 'a reading in flight').not.toBeNull();
      const line = lines.find((item) => item.id === id);
      if (line === undefined) throw new Error('the reading in flight was never queued');
      return line;
    },
    finish(id) {
      (tracker as ScriptedPlaybackTracker).finish(id);
    },
    cutOff(id) {
      (tracker as ScriptedPlaybackTracker).interrupt(id);
    },
  };
  return fx;
}

interface WithheldOptions {
  readonly tracking?: Tracking;
  /** False for a request that gives no words for a reading that renders to no words. */
  readonly words?: boolean;
  readonly subject?: ConfirmationRequest['subject'];
}

/**
 * Opens a confirmation whose first reading renders to no words when the queue sends it: the
 * request's words go out in its place, or nothing when it gives none. No reading is in flight
 * and nothing has been counted.
 */
function withheld(options: WithheldOptions = {}): Fixture {
  const fx = fixture(options.tracking);
  fx.readback = '';
  const overrides = options.subject === undefined ? {} : { subject: options.subject };
  fx.gate.begin(options.words === false ? fx.request(overrides) : fx.withholding(overrides));
  fx.flush();
  expect(fx.current(), 'the first reading rendered to no words').toMatchObject({
    state: 'reading',
    utteranceId: null,
    interruptions: 0,
  });
  expect(fx.texts(), 'what was said in place of the reading').toEqual(
    options.words === false ? [] : [WITHHELD],
  );
  return fx;
}

/**
 * The wait for the next reading ends: nothing is queued before it ends, and when it ends the gate
 * queues the reading again and waits on it. Returns that reading.
 */
function readingAfterWait(fx: Fixture, waitMs: number): Line {
  const queued = fx.lines.length;
  fx.scheduler.advanceBy(waitMs - 1);
  expect(fx.lines.length, 'lines queued before the wait ended').toBe(queued);
  fx.scheduler.advanceBy(1);
  expect(fx.lines.length, 'the reading queued as the wait ended').toBe(queued + 1);
  const reading = fx.inFlight();
  expect(reading.id, 'the reading the gate waits on').toBe(fx.lines.at(-1)?.id);
  return reading;
}

/**
 * Caller input arrives while the reading in flight still waits to be sent: the reading is taken
 * back unsent and no reading is in flight.
 */
function loseUnsent(fx: Fixture, signal: InterruptionSignal | undefined): Line {
  const reading = fx.inFlight();
  expect(reading.state, 'the reading in flight has not been sent').toBe('waiting');
  fx.gate.interrupted(signal);
  expect(reading.state, 'the reading lost before it was sent').toBe('cancelled');
  expect(fx.current().utteranceId, 'a reading in flight').toBeNull();
  return reading;
}

/** The caller speaks once the withheld line has gone out, and the wait after it ends. */
function readingAfterSpeech(fx: Fixture): Line {
  fx.gate.interrupted('utteranceEnded');
  return readingAfterWait(fx, QUIET_MS);
}

/**
 * The reading in flight went out with words: the tracker says it finished, a 1 inside the guard
 * window is discarded, the gate arms once the window has passed, and a fresh 1 consents once.
 */
function finishThenConsent(fx: Fixture): void {
  const reading = fx.inFlight();
  expect(reading, 'the reading in flight').toMatchObject({ state: 'sent', text: READBACK });
  fx.finish(reading.id);
  fx.scheduler.advanceBy(GUARD_MS - 1);
  expect(fx.gate.key('1'), 'a 1 inside the guard window').toBe('discarded');
  fx.scheduler.advanceBy(1);
  expect(fx.current(), 'once the guard window has passed').toMatchObject({
    state: 'armed',
    utteranceId: reading.id,
  });
  expect(fx.gate.key('1'), 'a fresh 1').toBe('consented');
  expect(fx.effects.map((effect) => effect.kind)).toEqual(['consented']);
  expect(fx.gate.pending(), 'the confirmation').toBeNull();
}

describe('[T06] consent gate: after a withheld reading, a reading lost before it was sent is not an interrupted readback', () => {
  it.each(SIGNAL_CASES)(
    '[T06] consent gate: a reading queued by the end of the wait after caller speech, lost to caller input ($name) before it was sent, leaves the count where it was, and the wait for the next reading starts as the signal says',
    ({ signal }) => {
      const fx = withheld();
      const first = readingAfterSpeech(fx);
      loseUnsent(fx, signal);
      expect(fx.current(), 'after the loss').toMatchObject({
        state: 'reading',
        utteranceId: null,
        interruptions: 0,
      });

      const again = readingAfterWait(fx, waitAfter(signal));
      expect(again.id, 'a new reading').not.toBe(first.id);
      fx.flush();
      expect(fx.texts(), 'everything said').toEqual([WITHHELD, WITHHELD]);
      expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 0 });
      expect(fx.effects, 'ended or consented').toEqual([]);
      expect(fx.errors).toEqual([]);
    },
  );

  it.each(SIGNAL_CASES)(
    '[T06] consent gate: a reading queued by a 7, lost to caller input ($name) before it was sent, leaves the count where it was, and the reading is tried again when the wait ends',
    ({ signal }) => {
      const fx = withheld();
      expect(fx.gate.key('7'), '7 after the withheld reading').toBe('repeating');
      loseUnsent(fx, signal);
      expect(fx.current(), 'after the loss').toMatchObject({
        state: 'reading',
        utteranceId: null,
        interruptions: 0,
      });

      readingAfterWait(fx, waitAfter(signal));
      fx.flush();
      expect(fx.texts(), 'everything said').toEqual([WITHHELD, WITHHELD]);
      expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 0 });
      expect(fx.errors).toEqual([]);
    },
  );

  it.each(UNKNOWING)(
    '[T06] consent gate: a reading queued by a re-prompt, as the %s tracker cannot tell whether the reading in flight finished, lost to caller input before it was sent, leaves the count where it was',
    (tracking) => {
      const fx = withheld({ tracking });
      expect(fx.gate.key('7'), '7 after the withheld reading').toBe('repeating');
      // A key while the reading in flight cannot be told finished: the gate says so and reads again.
      expect(fx.gate.key('1'), 'a 1 while that reading waits to be sent').toBe('reprompted');
      expect(fx.sendNext()?.text, 'the line that says so').toBe(UNCERTAIN);
      loseUnsent(fx, 'speaking');
      expect(fx.current(), 'after the loss').toMatchObject({
        state: 'reading',
        utteranceId: null,
        interruptions: 0,
      });

      readingAfterWait(fx, HOLD_MS);
      fx.flush();
      expect(fx.texts(), 'everything said').toEqual([WITHHELD, UNCERTAIN, WITHHELD]);
      expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 0 });
      expect(fx.effects, 'ended or consented').toEqual([]);
      expect(fx.errors).toEqual([]);
    },
  );

  it.each(TRACKINGS)(
    '[T06] consent gate: four readings in a row lost before they were sent: the stopped line is never said, and each time the wait ends the reading is queued and tried again (%s tracker)',
    (tracking) => {
      const fx = withheld({ tracking });
      const lost: Line[] = [readingAfterSpeech(fx)];
      for (let round = 1; round <= MAX_INTERRUPTED_READBACKS + 1; round += 1) {
        const signal = SIGNALS[round % SIGNALS.length];
        loseUnsent(fx, signal);
        expect(fx.current().interruptions, `the count after loss ${String(round)}`).toBe(0);
        lost.push(readingAfterWait(fx, waitAfter(signal)));
      }
      const last = lost.pop();
      expect(
        lost.map((line) => line.state),
        'the four readings lost',
      ).toEqual(['cancelled', 'cancelled', 'cancelled', 'cancelled']);
      expect(fx.lines, 'every line queued: the withheld one, four lost and one more').toHaveLength(
        6,
      );

      fx.flush();
      expect(last?.state, 'the fifth reading').toBe('sent');
      expect(fx.texts(), 'everything said').toEqual([WITHHELD, WITHHELD]);
      expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
      expect(fx.effects, 'ended or consented').toEqual([]);
      expect(fx.errors).toEqual([]);
    },
  );
});

describe('[T06] consent gate: keys once a reading was lost while the last reading had no words', () => {
  /** The withheld reading, caller speech, and the reading after it lost before it was sent. */
  function afterLoss(tracking: Tracking = 'scripted'): Fixture {
    const fx = withheld({ tracking });
    readingAfterSpeech(fx);
    loseUnsent(fx, 'speaking');
    return fx;
  }

  it.each(TRACKINGS)(
    '[T06] consent gate: with no reading in flight, 7 is repeating and reads again: the words for a withheld reading while the bill cannot be checked, the request in full once it can (%s tracker)',
    (tracking) => {
      const fx = afterLoss(tracking);
      expect(fx.gate.key('7'), '7 with no reading in flight').toBe('repeating');
      const reading = fx.inFlight();
      expect(reading.state, 'the reading 7 queued').toBe('waiting');
      fx.flush();
      expect(fx.texts(), 'everything said').toEqual([WITHHELD, WITHHELD]);
      expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 0 });

      fx.readback = READBACK;
      expect(fx.gate.key('7'), '7 once the bill can be checked').toBe('repeating');
      fx.flush();
      expect(fx.texts(), 'everything said').toEqual([WITHHELD, WITHHELD, READBACK]);
      expect(fx.inFlight().text, 'the reading in flight').toBe(READBACK);
      if (tracking === 'scripted') finishThenConsent(fx);
      else expect(fx.gate.key('1'), 'a 1 that cannot be told finished').toBe('reprompted');
      expect(fx.errors).toEqual([]);
    },
  );

  it('[T06] consent gate: with no reading in flight, 2 is cancelled, and nothing more is said or read', () => {
    const fx = afterLoss();
    const queued = fx.lines.length;
    expect(fx.gate.key('2')).toBe('cancelled');
    expect(fx.effects.map((effect) => effect.reason)).toEqual(['cancelled']);
    expect(fx.gate.pending()).toBeNull();
    fx.scheduler.advanceBy(LIFE_MS);
    fx.flush();
    expect(fx.lines, 'lines queued after the 2').toHaveLength(queued);
    expect(fx.texts(), 'everything said').toEqual([WITHHELD]);
  });

  it('[T06] consent gate: with no reading in flight, the star key is released to the call and changes nothing', () => {
    const fx = afterLoss();
    const before = fx.current();
    const queued = fx.lines.length;
    expect(fx.gate.key('*')).toBe('released');
    expect(fx.current()).toEqual(before);
    expect(fx.lines, 'lines queued after the star key').toHaveLength(queued);
  });

  const DROPPED: readonly DtmfKey[] = DTMF_KEYS.filter(
    (key) => key !== '2' && key !== '7' && key !== '*',
  );

  it.each(DROPPED)(
    '[T06] consent gate: with no reading in flight, %s is discarded: nothing is queued, sent or counted',
    (key) => {
      const fx = afterLoss();
      const before = fx.current();
      const queued = fx.lines.length;
      expect(fx.gate.key(key)).toBe('discarded');
      expect(fx.current()).toEqual(before);
      expect(fx.lines, 'lines queued after the key').toHaveLength(queued);
      expect(fx.effects, 'ended or consented').toEqual([]);
    },
  );
});

describe('[T06] consent gate: a reading said with words ends the time in which losses are not counted', () => {
  it('[T06] consent gate: after a reading lost while the last reading had no words, a later reading sent with words counts one when interrupted, and three such stop the replays with the stopped line said once', () => {
    const fx = withheld();
    readingAfterSpeech(fx);
    loseUnsent(fx, 'utteranceEnded');
    expect(fx.current().interruptions, 'after the loss').toBe(0);
    readingAfterWait(fx, QUIET_MS);
    fx.readback = READBACK;

    for (let cut = 1; cut <= MAX_INTERRUPTED_READBACKS; cut += 1) {
      const reading = fx.inFlight();
      fx.flush();
      expect(reading, `reading ${String(cut)} with words`).toMatchObject({
        state: 'sent',
        text: READBACK,
      });
      expect(fx.current().utteranceId, 'still in flight once sent').toBe(reading.id);
      fx.gate.interrupted('utteranceEnded');
      expect(fx.current().interruptions, `after cut ${String(cut)}`).toBe(cut);
      if (cut < MAX_INTERRUPTED_READBACKS) readingAfterWait(fx, QUIET_MS);
    }
    fx.scheduler.advanceBy(QUIET_MS);
    fx.flush();
    expect(fx.texts(), 'everything said').toEqual([
      WITHHELD,
      READBACK,
      READBACK,
      READBACK,
      STOPPED,
    ]);

    fx.gate.interrupted('speaking');
    fx.scheduler.advanceBy(HOLD_MS);
    fx.flush();
    expect(fx.texts(), 'the stopped line is said once').toEqual([
      WITHHELD,
      READBACK,
      READBACK,
      READBACK,
      STOPPED,
    ]);
    expect(fx.current()).toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: MAX_INTERRUPTED_READBACKS,
    });
    expect(fx.errors).toEqual([]);
  });

  it('[T06] consent gate: after a withheld reading, the next reading sent with words and interrupted three times stops the replays as always, with the stopped line said once', () => {
    const fx = withheld();
    readingAfterSpeech(fx);
    fx.readback = READBACK;
    for (let cut = 1; cut <= MAX_INTERRUPTED_READBACKS; cut += 1) {
      fx.flush();
      fx.gate.interrupted('speaking');
      expect(fx.current().interruptions, `after cut ${String(cut)}`).toBe(cut);
      if (cut < MAX_INTERRUPTED_READBACKS) readingAfterWait(fx, HOLD_MS);
    }
    fx.scheduler.advanceBy(HOLD_MS);
    fx.flush();
    fx.gate.interrupted('utteranceEnded');
    fx.scheduler.advanceBy(QUIET_MS);
    fx.flush();
    expect(fx.texts(), 'everything said').toEqual([
      WITHHELD,
      READBACK,
      READBACK,
      READBACK,
      STOPPED,
    ]);
    expect(fx.current()).toMatchObject({
      utteranceId: null,
      interruptions: MAX_INTERRUPTED_READBACKS,
    });
  });

  it('[T06] consent gate: once a reading after the withheld one has been sent with words, a later reading lost before it was sent counts as always', () => {
    const fx = withheld();
    readingAfterSpeech(fx);
    fx.readback = READBACK;
    fx.flush();
    fx.gate.interrupted('utteranceEnded');
    expect(fx.current().interruptions, 'the reading with words, cut into').toBe(1);
    readingAfterWait(fx, QUIET_MS);
    loseUnsent(fx, 'utteranceEnded');
    expect(fx.current().interruptions, 'the next reading, lost before it was sent').toBe(2);
    expect(fx.texts(), 'everything said').toEqual([WITHHELD, READBACK]);
  });
});

describe('[T06] consent gate: after the replays stopped, a withheld reading after a 7', () => {
  it('[T06] consent gate: readings lost while the last reading had no words are not counted and are tried again when the wait ends; once a reading is said with words and interrupted, the count rises and the stopped line is said again', () => {
    const fx = fixture();
    fx.gate.begin(fx.withholding());
    for (let cut = 1; cut <= MAX_INTERRUPTED_READBACKS; cut += 1) {
      fx.flush();
      fx.gate.interrupted('utteranceEnded');
      fx.scheduler.advanceBy(QUIET_MS);
    }
    fx.flush();
    expect(fx.texts(), 'three readings cut into, then the stopped line').toEqual([
      READBACK,
      READBACK,
      READBACK,
      STOPPED,
    ]);
    expect(fx.current()).toMatchObject({
      utteranceId: null,
      interruptions: MAX_INTERRUPTED_READBACKS,
    });

    fx.readback = '';
    expect(fx.gate.key('7'), '7 once the replays stopped').toBe('repeating');
    fx.flush();
    expect(fx.texts().at(-1), 'said in place of the reading').toBe(WITHHELD);

    readingAfterSpeech(fx);
    loseUnsent(fx, 'speaking');
    expect(fx.current().interruptions, 'after the first loss').toBe(MAX_INTERRUPTED_READBACKS);
    readingAfterWait(fx, HOLD_MS);
    loseUnsent(fx, undefined);
    expect(fx.current().interruptions, 'after the second loss').toBe(MAX_INTERRUPTED_READBACKS);
    const said = readingAfterWait(fx, HOLD_MS);

    fx.readback = READBACK;
    fx.flush();
    expect(said, 'the reading said with words').toMatchObject({ state: 'sent', text: READBACK });
    expect(fx.current().utteranceId).toBe(said.id);
    fx.gate.interrupted('speaking');
    expect(fx.current().interruptions, 'that reading cut into').toBe(MAX_INTERRUPTED_READBACKS + 1);
    fx.scheduler.advanceBy(HOLD_MS);
    fx.flush();
    expect(fx.texts(), 'everything said').toEqual([
      READBACK,
      READBACK,
      READBACK,
      STOPPED,
      WITHHELD,
      READBACK,
      STOPPED,
    ]);
    expect(fx.errors).toEqual([]);
  });
});

describe('[T06] consent gate: confirmations whose readings have words behave as before', () => {
  it('[T06] consent gate: readings that always have words, lost before they were sent, each count, and the stopped line is said after three', () => {
    const fx = fixture();
    fx.gate.begin(fx.withholding());
    for (let lost = 1; lost <= MAX_INTERRUPTED_READBACKS; lost += 1) {
      loseUnsent(fx, 'utteranceEnded');
      expect(fx.current().interruptions, `after loss ${String(lost)}`).toBe(lost);
      if (lost < MAX_INTERRUPTED_READBACKS) readingAfterWait(fx, QUIET_MS);
    }
    fx.scheduler.advanceBy(QUIET_MS);
    fx.flush();
    expect(fx.texts(), 'everything said').toEqual([STOPPED]);
    expect(fx.current()).toMatchObject({
      utteranceId: null,
      interruptions: MAX_INTERRUPTED_READBACKS,
    });
  });

  it('[T06] consent gate: with readings that always have words, a reading queued by a 7 once armed and lost before it was sent counts', () => {
    const fx = fixture();
    fx.gate.begin(fx.withholding());
    fx.flush();
    fx.finish(fx.inFlight().id);
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current().state).toBe('armed');
    expect(fx.gate.key('7')).toBe('repeating');
    loseUnsent(fx, 'utteranceEnded');
    expect(fx.current().interruptions).toBe(1);
    readingAfterWait(fx, QUIET_MS);
    fx.flush();
    expect(fx.texts(), 'everything said').toEqual([READBACK, READBACK]);
  });

  it.each(UNKNOWING)(
    '[T06] consent gate: with readings that always have words, a reading queued by a re-prompt and lost before it was sent counts (%s tracker)',
    (tracking) => {
      const fx = fixture(tracking);
      fx.gate.begin(fx.withholding());
      expect(fx.gate.key('1'), 'a 1 while the first reading waits to be sent').toBe('reprompted');
      expect(fx.sendNext()?.text).toBe(UNCERTAIN);
      loseUnsent(fx, 'speaking');
      expect(fx.current().interruptions).toBe(1);
      readingAfterWait(fx, HOLD_MS);
      fx.flush();
      expect(fx.texts(), 'everything said').toEqual([UNCERTAIN, READBACK]);
    },
  );

  it('[T06] consent gate: with readings that always have words, a 7 while no reading is in flight before the replays stop is discarded', () => {
    const fx = fixture();
    fx.gate.begin(fx.withholding());
    loseUnsent(fx, 'utteranceEnded');
    const queued = fx.lines.length;
    expect(fx.gate.key('7')).toBe('discarded');
    expect(fx.lines, 'lines queued after the 7').toHaveLength(queued);
    expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 1 });
  });

  it('[T06] consent gate: a request that gives no words for a withheld reading, whose readings render to no words: its readings lost before they were sent are not counted, and nothing is said in place of them', () => {
    const fx = withheld({
      words: false,
      subject: { kind: 'withdrawal', requestId: RequestIdSchema.parse('request-a') },
    });
    readingAfterSpeech(fx);
    for (let round = 1; round <= MAX_INTERRUPTED_READBACKS + 1; round += 1) {
      loseUnsent(fx, 'speaking');
      expect(fx.current().interruptions, `after loss ${String(round)}`).toBe(0);
      readingAfterWait(fx, HOLD_MS);
    }
    fx.flush();
    expect(fx.texts(), 'everything said').toEqual([]);
    expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
    expect(fx.effects, 'ended or consented').toEqual([]);
  });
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

/** Each walk is named by its seed in every message it fails with. */
const WALK_SEEDS: readonly number[] = [1, 7, 42, 99, 777, 2_024, 4_242, 8_080, 31_337, 65_535];
const WALK_STEPS = 1_500;

const TIME_STEPS: readonly number[] = [
  1,
  GUARD_MS - 1,
  GUARD_MS,
  QUIET_MS - 1,
  QUIET_MS,
  HOLD_MS - 1,
  HOLD_MS,
];

/** What a walk checks after every step. */
type Invariant = 'arming' | 'mark';

/** How often a walk met what its check is about, so that a check that never applied shows. */
interface Coverage {
  /** Confirmations and readings the gate was seen armed on, consents included. */
  armed: number;
  /** Readings lost before they were sent while no reading had words since one had none. */
  lostUnderMark: number;
}

/**
 * Runs one walk over keys, caller signals and none, sends (so readings are lost before they were
 * sent whenever caller input comes first), readings that render with and without words, finishes
 * and cut-offs of what was actually sent (scripted tracker only; a finish is now and then followed
 * at once by the guard window, so that arming is met often), and time. When a confirmation ends,
 * a new one is opened. Even seeds give words for a withheld reading; odd seeds give none.
 *
 * `arming`: the gate never consents and is never armed unless the reading it waits on was sent
 * with words, the tracker reported it finished, and the guard window has passed since.
 *
 * `mark`: while no reading has rendered with words since the last reading that rendered to no
 * words, the count of interrupted readbacks never rises and the stopped line is never sent.
 *
 * It returns how often it met what each check is about.
 */
function walk(tracking: Tracking, seed: number, invariant: Invariant): Coverage {
  const coverage: Coverage = { armed: 0, lostUnderMark: 0 };
  const random = seeded(seed);
  const pick = <T>(items: readonly T[]): T => {
    const index = Math.floor(random() * items.length);
    if (index >= items.length) throw new Error('nothing to pick from');
    // `undefined` is one of the caller signals to pick from, so the item is not checked.
    return items[index] as T;
  };
  const fx = fixture(tracking);
  fx.readback = '';
  const open = (): Confirmation => fx.gate.begin(seed % 2 === 0 ? fx.withholding() : fx.request());
  let confirmation = open();
  /** When the tracker reported each sent utterance finished, since it was last cut off. */
  const finishedAt = new Map<UtteranceId, number>();
  /** The count when the last reading rendered to no words, while none has rendered with words. */
  let mark: { readonly count: number; readonly sentBefore: number } | null = null;

  /**
   * Each confirmation and reading the gate was seen armed on. Each is checked when first seen: what
   * the tracker says later, a cut-off included, changes an armed confirmation only when a key comes.
   */
  const checked = new Set<string>();

  const sentText = (id: UtteranceId): string | null =>
    fx.lines.find((line) => line.id === id && line.state === 'sent')?.text ?? null;
  const checkArmedOn = (armed: Confirmation, at: number, where: string): void => {
    const reading = armed.utteranceId;
    expect(reading, `${where}: the reading armed on`).not.toBeNull();
    if (reading === null) return;
    const seen = `${armed.id} ${reading}`;
    if (checked.has(seen)) return;
    checked.add(seen);
    coverage.armed += 1;
    expect(sentText(reading), `${where}: the reading armed on was sent with words`).toBe(READBACK);
    const finished = finishedAt.get(reading);
    expect(finished, `${where}: the tracker reported that reading finished`).toBeDefined();
    if (finished === undefined) return;
    expect(at - finished, `${where}: time since that finish`).toBeGreaterThanOrEqual(GUARD_MS);
  };

  for (let step = 0; step < WALK_STEPS; step += 1) {
    const where = `seed ${String(seed)}, step ${String(step)}`;
    const effectsBefore = fx.effects.length;
    let rendered: Line | null = null;
    const roll = random();
    if (roll < 0.2) {
      const key: DtmfKey =
        random() < 0.3 ? '1' : random() < 0.45 ? '7' : random() < 0.06 ? '2' : pick(DTMF_KEYS);
      fx.gate.key(key);
    } else if (roll < 0.38) {
      const awaited = fx.gate.pending()?.utteranceId ?? null;
      const waiting = fx.lines.some((line) => line.id === awaited && line.state === 'waiting');
      if (mark !== null && waiting) coverage.lostUnderMark += 1;
      fx.gate.interrupted(pick(SIGNALS));
    } else if (roll < 0.58) {
      rendered = fx.sendNext();
    } else if (roll < 0.66) {
      fx.readback = fx.readback === '' ? READBACK : '';
    } else if (roll < 0.86) {
      const sent = fx.lines.filter((line) => line.state === 'sent');
      if (tracking === 'scripted' && sent.length > 0) {
        // Mostly the reading the gate waits on, if it was sent; else mostly the last line sent.
        const awaited = sent.find((line) => line.id === fx.gate.pending()?.utteranceId);
        const line =
          awaited !== undefined && random() < 0.6
            ? awaited
            : random() < 0.7
              ? (sent.at(-1) ?? pick(sent))
              : pick(sent);
        if (roll < 0.8) {
          if (!finishedAt.has(line.id)) finishedAt.set(line.id, fx.scheduler.now());
          fx.finish(line.id);
          // Now and then nothing else happens until the guard window has passed.
          if (random() < 0.4) fx.scheduler.advanceBy(GUARD_MS);
        } else {
          finishedAt.delete(line.id);
          fx.cutOff(line.id);
        }
      }
    } else {
      fx.scheduler.advanceBy(random() < 0.7 ? pick(TIME_STEPS) : Math.floor(random() * 2_000));
    }

    for (const effect of fx.effects.slice(effectsBefore)) {
      if (effect.kind === 'consented' && invariant === 'arming') {
        checkArmedOn(effect.confirmation, effect.at, `${where}, consent`);
      }
    }

    const pending = fx.gate.pending();
    if (pending?.state === 'armed' && invariant === 'arming') {
      checkArmedOn(pending, fx.scheduler.now(), `${where}, armed`);
    }

    if (invariant === 'mark') {
      if (pending === null || pending.id !== confirmation.id) {
        mark = null;
      } else if (rendered !== null && (rendered.text === '' || rendered.text === WITHHELD)) {
        // A reading rendered to no words: only readings can, and only they give these words.
        mark = { count: pending.interruptions, sentBefore: fx.texts().length };
      } else if (rendered?.text === READBACK) {
        mark = null;
      }
      if (mark !== null && pending !== null) {
        expect(pending.interruptions, `${where}: the count since a reading had no words`).toBe(
          mark.count,
        );
        expect(
          fx.texts().slice(mark.sentBefore),
          `${where}: said since a reading had no words`,
        ).not.toContain(STOPPED);
      }
    }

    if (pending === null) {
      confirmation = open();
      mark = null;
    }
  }
  expect(fx.errors, `seed ${String(seed)}: errors in gate timers`).toEqual([]);
  return coverage;
}

describe('[T06] consent gate: seeded walks after readings with and without words', () => {
  it.each(TRACKINGS)(
    `[T06] consent gate: under the %s tracker, seeds ${WALK_SEEDS.join(', ')}: the gate never consents and is never armed unless a reading sent with words was reported finished and the guard window has passed since`,
    (tracking) => {
      let armed = 0;
      for (const seed of WALK_SEEDS) armed += walk(tracking, seed, 'arming').armed;
      // Only the scripted tracker ever reports a reading finished.
      if (tracking === 'scripted')
        expect(armed, 'times the gate was seen armed').toBeGreaterThan(0);
      else expect(armed, 'times the gate was seen armed').toBe(0);
    },
  );

  it.each(TRACKINGS)(
    `[T06] consent gate: under the %s tracker, seeds ${WALK_SEEDS.join(', ')}: while no reading has rendered with words since the last that rendered to no words, the count never rises and the stopped line is never said`,
    (tracking) => {
      let lost = 0;
      for (const seed of WALK_SEEDS) lost += walk(tracking, seed, 'mark').lostUnderMark;
      expect(lost, 'readings lost before they were sent in that time').toBeGreaterThan(0);
    },
  );
});
