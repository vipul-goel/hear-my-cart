import { CallHandleSchema, DraftIdSchema, VersionSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import {
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
} from '../playback/index.js';
import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type Confirmation,
  type ConfirmationRequest,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type Utterance,
  type UtteranceId,
} from '../types.js';
import { createGate, type CallConsentGate } from './consent-gate.js';

/*
 * Which renderings of a reading end the time in which the consent gate counts no lost reading
 * (docs/TEST_PLAN.md, T06; docs/TRD.md, section 9.4; docs/FEATURES.md, section 6.5).
 *
 * Once the reading a confirmation waits on has rendered to no words, the confirmation is marked:
 * no reading of it has been said, so a reading it loses is no interrupted readback. The mark ends
 * when a reading of that confirmation renders with words, the first time the queue renders it
 * once it is queued, while the confirmation is still pending. These tests pin the edges of that:
 * - a render that fails says nothing, so the mark stays, though the queue no longer holds the
 *   reading when the caller speaks;
 * - a reading the gate had taken for lost that the queue still sends with words has been said, so
 *   the mark ends, and readings lost after it count as for any confirmation whose readings have
 *   words;
 * - a second rendering, a rendering inside the queue's `say`, and a rendering of a reading of a
 *   confirmation that has ended send nothing of the pending confirmation, so they leave the mark;
 * - while a reading queued under the mark is in flight, keys act as for any reading in flight.
 *
 * The stand-in speech queue renders a line only when the test sends it, drops a line whose render
 * fails or has no words, reports a sent line to the tracker, and takes back only a line that still
 * waits. It can be told to take nothing back, as a queue that failed to cancel would, and to render
 * each line inside `say` as well.
 */

const GUARD_MS = 300;
const QUIET_MS = 1_500;
/** The wait after `speaking`: the hold limit, or the quiet window if longer. */
const HOLD_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);
const LIFE_MS = 45_000;
const VERSION = VersionSchema.parse(5);

const READBACK = 'Ask the cashier to change two packets to one? Press 1 after the prompt.';
const WITHHELD = 'I cannot read your request back now. Nothing was sent. Press 7 to try again.';
const UNCERTAIN = 'Nothing was sent. I will read it again.';
const STOPPED = 'The message was interrupted three times, so nothing was sent.';

type Tracking = 'scripted' | 'event' | 'fail-closed';

interface Line {
  readonly id: UtteranceId;
  readonly utterance: Utterance;
  /**
   * `waiting` until the queue takes it; `sent` once its words went out; `dropped` when its render
   * failed or had no words; `cancelled` when it was taken back unsent.
   */
  state: 'waiting' | 'rendering' | 'sent' | 'dropped' | 'cancelled';
  text: string | null;
}

interface Fixture {
  readonly gate: CallConsentGate;
  readonly scheduler: FakeScheduler;
  readonly lines: Line[];
  /** How each confirmation ended, in order: `consented` or the reason. */
  readonly endings: string[];
  readonly errors: unknown[];
  /** What the readback renders to when the queue takes it: empty while the bill cannot be checked. */
  readback: string;
  /** While true, the readback throws when it is rendered. */
  failRender: boolean;
  /** While false, the queue takes nothing back and answers false, as a queue that failed to. */
  cancels: boolean;
  /** A request that gives `WITHHELD` for a reading that renders to no words. */
  readonly request: (overrides?: Partial<ConfirmationRequest>) => ConfirmationRequest;
  /** Sends the given waiting line, or the oldest one; null when none waits. */
  readonly send: (id?: UtteranceId) => Line | null;
  readonly flush: () => void;
  /** Renders a line once more, as no queue does, and gives what it rendered. */
  readonly renderAgain: (id: UtteranceId) => unknown;
  readonly texts: () => string[];
  readonly current: () => Confirmation;
  /** The line of the reading the pending confirmation waits on; fails when none is in flight. */
  readonly inFlight: () => Line;
  readonly finish: (id: UtteranceId) => void;
}

interface FixtureOptions {
  readonly tracking?: Tracking;
  /** A queue that also renders each line inside `say`, before the gate knows its utterance. */
  readonly renderInSay?: boolean;
}

function fixture(options: FixtureOptions = {}): Fixture {
  const scheduler = createFakeScheduler(1_000_000);
  const tracker: PlaybackTracker =
    options.tracking === 'fail-closed'
      ? createFailClosedPlaybackTracker()
      : options.tracking === 'event'
        ? createEventPlaybackTracker({
            clock: scheduler,
            logger: createLogger({ destination: createLineCapture().destination }),
          })
        : createScriptedPlaybackTracker();
  const lines: Line[] = [];
  const endings: string[] = [];
  const errors: unknown[] = [];
  let count = 0;

  const gate = createGate(
    {
      call: CallHandleSchema.parse('unsaid-call'),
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
          if (options.renderInSay === true) {
            try {
              utterance.render();
            } catch {
              // Only what the gate does with the rendering matters here.
            }
          }
          return id;
        },
        cancel(id: UtteranceId): boolean {
          const line = lines.find((item) => item.id === id);
          if (!fx.cancels || line?.state !== 'waiting') return false;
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
        consented: () => endings.push('consented'),
        ended: (_confirmation, reason) => endings.push(reason),
      },
    },
    { reportError: (error) => errors.push(error) },
  );

  const send = (id?: UtteranceId): Line | null => {
    const line = lines.find(
      (item) => item.state === 'waiting' && (id === undefined || item.id === id),
    );
    if (line === undefined) return null;
    line.state = 'rendering';
    let text: unknown;
    try {
      text = line.utterance.render();
    } catch {
      text = null;
    }
    if (typeof text !== 'string' || text.length === 0) {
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
    lines,
    endings,
    errors,
    readback: READBACK,
    failRender: false,
    cancels: true,
    request: (overrides = {}) => ({
      subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
      targetVersion: VERSION,
      currentTargetVersion: () => VERSION,
      readback: () => {
        if (fx.failRender) throw new Error('the readback failed');
        return fx.readback;
      },
      readbackWithheld: () => WITHHELD,
      expiresAt: scheduler.now() + LIFE_MS,
      ...overrides,
    }),
    send,
    flush() {
      for (let taken = 0; send() !== null; taken += 1) {
        if (taken >= 100) throw new Error('the queue never emptied');
      }
    },
    renderAgain(id) {
      const line = lines.find((item) => item.id === id);
      if (line === undefined) throw new Error('unknown utterance');
      return line.utterance.render();
    },
    texts: () => lines.filter((line) => line.state === 'sent').map((line) => line.text ?? ''),
    current() {
      const pending = gate.pending();
      if (pending === null) throw new Error('nothing pending');
      return pending;
    },
    inFlight() {
      const id = fx.current().utteranceId;
      const line = lines.find((item) => item.id === id);
      if (id === null || line === undefined) throw new Error('no reading in flight');
      return line;
    },
    finish(id) {
      (tracker as ScriptedPlaybackTracker).finish(id);
    },
  };
  return fx;
}

/**
 * Opens a confirmation whose first reading renders to no words when the queue sends it: the words
 * for that case go out in its place, no reading is in flight, and nothing has been counted.
 */
function marked(options: FixtureOptions = {}): Fixture {
  const fx = fixture(options);
  fx.readback = '';
  fx.gate.begin(fx.request());
  fx.flush();
  expect(fx.texts(), 'said in place of the first reading').toEqual([WITHHELD]);
  expect(fx.current(), 'after the first reading').toMatchObject({
    state: 'reading',
    utteranceId: null,
    interruptions: 0,
  });
  return fx;
}

/** Lets the wait after caller speech run out, and gives the reading it queued. */
function readingAfterWait(fx: Fixture, waitMs: number): Line {
  const queued = fx.lines.length;
  fx.scheduler.advanceBy(waitMs - 1);
  expect(fx.lines, 'lines queued before the wait ended').toHaveLength(queued);
  fx.scheduler.advanceBy(1);
  const reading = fx.inFlight();
  expect(reading.id, 'the reading queued as the wait ended').toBe(fx.lines.at(-1)?.id);
  return reading;
}

describe('[T06] consent gate: a reading that says nothing leaves the mark', () => {
  it('[T06] consent gate: while the mark stands, a reading whose render failed is no interrupted readback when the caller speaks, though the queue no longer holds it; the reading is tried again when the wait ends, and 7 still reads again', () => {
    const fx = marked();
    fx.gate.interrupted('utteranceEnded');
    const reading = readingAfterWait(fx, QUIET_MS);

    fx.failRender = true;
    expect(fx.send(reading.id)?.state, 'the reading whose render failed').toBe('dropped');
    expect(fx.current().utteranceId, 'the reading the gate still waits on').toBe(reading.id);
    fx.gate.interrupted('speaking');
    expect(fx.current(), 'after the caller spoke').toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: 0,
    });

    fx.failRender = false;
    readingAfterWait(fx, HOLD_MS);
    fx.flush();
    expect(fx.texts(), 'everything said').toEqual([WITHHELD, WITHHELD]);
    expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 0 });
    expect(fx.gate.key('7'), '7 with no reading in flight').toBe('repeating');
    expect(fx.errors).toEqual([]);
  });

  it('[T06] consent gate: with readings that have words, a reading whose render failed is an interrupted readback when the caller speaks, as before', () => {
    const fx = fixture();
    fx.failRender = true;
    fx.gate.begin(fx.request());
    const reading = fx.inFlight();
    expect(fx.send(reading.id)?.state, 'the reading whose render failed').toBe('dropped');
    fx.gate.interrupted('utteranceEnded');
    expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 1 });

    fx.failRender = false;
    readingAfterWait(fx, QUIET_MS);
    fx.flush();
    expect(fx.texts(), 'everything said').toEqual([READBACK]);
    expect(fx.gate.key('7'), '7 while that reading is in flight').toBe('discarded');
  });

  it('[T06] consent gate: a second rendering with words of the reading that rendered to no words leaves the mark: a reading lost after it is not counted, and only a reading the queue sends with words ends the mark', () => {
    const fx = marked();
    const first = fx.lines[0];
    if (first === undefined) throw new Error('no reading was queued');
    fx.readback = READBACK;
    expect(fx.renderAgain(first.id), 'the second rendering').toBe(READBACK);
    expect(fx.texts(), 'everything said').toEqual([WITHHELD]);

    fx.gate.interrupted('utteranceEnded');
    readingAfterWait(fx, QUIET_MS);
    fx.gate.interrupted('speaking');
    expect(fx.current(), 'the reading lost before it was sent').toMatchObject({
      utteranceId: null,
      interruptions: 0,
    });

    const said = readingAfterWait(fx, HOLD_MS);
    fx.flush();
    expect(said, 'the reading sent with words').toMatchObject({ state: 'sent', text: READBACK });
    fx.gate.interrupted('utteranceEnded');
    expect(fx.current().interruptions, 'that reading cut into').toBe(1);
  });

  it('[T06] consent gate: a rendering inside the queue’s say leaves the mark, with words too; the reading ends the mark once the queue renders it to send it', () => {
    const fx = marked({ renderInSay: true });
    fx.readback = READBACK;
    expect(fx.gate.key('7'), '7 with no reading in flight').toBe('repeating');
    fx.gate.interrupted('utteranceEnded');
    expect(fx.current(), 'the reading lost before it was sent').toMatchObject({
      utteranceId: null,
      interruptions: 0,
    });

    const said = readingAfterWait(fx, QUIET_MS);
    fx.flush();
    expect(said, 'the reading sent with words').toMatchObject({ state: 'sent', text: READBACK });
    fx.gate.interrupted('utteranceEnded');
    expect(fx.current().interruptions, 'that reading cut into').toBe(1);
    expect(fx.texts(), 'everything said').toEqual([WITHHELD, READBACK]);
  });

  it('[T06] consent gate: a reading of a confirmation that has ended, sent with words after the next confirmation was marked, leaves that mark', () => {
    const fx = fixture();
    fx.gate.begin(fx.request({ readback: () => READBACK }));
    const earlier = fx.inFlight();
    // The queue cannot take the earlier reading back when the next confirmation replaces it.
    fx.cancels = false;
    fx.readback = '';
    fx.gate.begin(fx.request());
    fx.cancels = true;
    expect(fx.endings, 'the earlier confirmation').toEqual(['replaced']);
    const next = fx.inFlight();
    expect(fx.send(next.id)?.state, 'the next one’s reading').toBe('sent');
    expect(fx.texts(), 'said in its place').toEqual([WITHHELD]);

    expect(fx.send(earlier.id)?.text, 'the earlier reading').toBe(READBACK);
    expect(fx.gate.key('7'), '7 with no reading in flight').toBe('repeating');
    fx.gate.interrupted('utteranceEnded');
    expect(fx.current(), 'the reading lost before it was sent').toMatchObject({
      utteranceId: null,
      interruptions: 0,
    });
    expect(fx.errors).toEqual([]);
  });
});

describe('[T06] consent gate: a reading said with words ends the mark, whichever reading it is', () => {
  it('[T06] consent gate: a reading the gate took for lost while the mark stood, which the queue still sends with words, ends the mark: it arms nothing, 7 with none in flight is discarded, and the next reading lost before it was sent counts', () => {
    const fx = marked();
    expect(fx.gate.key('7'), '7 with no reading in flight').toBe('repeating');
    const lost = fx.inFlight();
    // The queue cannot take that reading back when the caller speaks.
    fx.cancels = false;
    fx.gate.interrupted('utteranceEnded');
    fx.cancels = true;
    expect(lost.state, 'the reading still waits in the queue').toBe('waiting');
    expect(fx.current(), 'after the loss').toMatchObject({ utteranceId: null, interruptions: 0 });

    fx.readback = READBACK;
    expect(fx.send(lost.id)?.text, 'the reading sent all the same').toBe(READBACK);
    fx.finish(lost.id);
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current(), 'its finish arms nothing').toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: 0,
    });
    expect(fx.gate.key('7'), '7 with no reading in flight').toBe('discarded');

    readingAfterWait(fx, QUIET_MS - GUARD_MS);
    fx.gate.interrupted('utteranceEnded');
    expect(fx.current(), 'the next reading lost before it was sent').toMatchObject({
      utteranceId: null,
      interruptions: 1,
    });
    expect(fx.endings, 'ended or consented').toEqual([]);
  });
});

describe('[T06] consent gate: keys while a reading queued under the mark is in flight', () => {
  /**
   * Three readings sent with words and cut into stop the replays; 7 then has the reading read
   * again, and it renders to no words; 7 once more queues a reading, which is in flight unsent.
   */
  function stoppedMarkedInFlight(tracking: Tracking): Fixture {
    const fx = fixture({ tracking });
    fx.gate.begin(fx.request());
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
    fx.readback = '';
    expect(fx.gate.key('7'), '7 once the replays stopped').toBe('repeating');
    fx.flush();
    expect(fx.texts().at(-1), 'said in place of that reading').toBe(WITHHELD);
    expect(fx.gate.key('7'), '7 while the mark stands').toBe('repeating');
    expect(fx.inFlight().state, 'the reading 7 queued').toBe('waiting');
    return fx;
  }

  it('[T06] consent gate: under the scripted tracker 7, 1 and the hash key are discarded while that reading is in flight, also once the replays have stopped; once it renders to no words, 7 reads again and the hash key is released', () => {
    const fx = stoppedMarkedInFlight('scripted');
    const queued = fx.lines.length;
    for (const key of ['7', '1', '#'] as const) expect(fx.gate.key(key), key).toBe('discarded');
    expect(fx.lines, 'lines queued for those keys').toHaveLength(queued);
    expect(fx.current().interruptions).toBe(MAX_INTERRUPTED_READBACKS);

    fx.flush();
    expect(fx.texts().at(-1), 'said in place of that reading').toBe(WITHHELD);
    expect(fx.gate.key('#'), 'the hash key with no reading in flight').toBe('released');
    expect(fx.gate.key('7'), '7 with no reading in flight').toBe('repeating');
  });

  it.each(['event', 'fail-closed'] as const)(
    '[T06] consent gate: under the %s tracker a key while that reading is in flight re-prompts, as for any reading in flight, and the count stays',
    (tracking) => {
      const fx = stoppedMarkedInFlight(tracking);
      expect(fx.gate.key('#'), 'the hash key').toBe('reprompted');
      fx.flush();
      expect(fx.texts().slice(-2), 'the re-prompt, then the reading').toEqual([
        UNCERTAIN,
        WITHHELD,
      ]);
      expect(fx.current()).toMatchObject({
        state: 'reading',
        utteranceId: null,
        interruptions: MAX_INTERRUPTED_READBACKS,
      });
      expect(fx.gate.key('#'), 'the hash key with no reading in flight').toBe('released');
    },
  );
});
