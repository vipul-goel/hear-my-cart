import { CallHandleSchema, DraftIdSchema, VersionSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createScriptedPlaybackTracker } from '../playback/index.js';
import type {
  Confirmation,
  ConfirmationRequest,
  ScriptedPlaybackTracker,
  Utterance,
  UtteranceId,
} from '../types.js';
import { createGate, type CallConsentGate } from './consent-gate.js';

/*
 * How the consent gate says the words a request gives in place of a reading that renders to no
 * words. The words are rendered in that reading's place, when the speech queue sends the reading,
 * so they go out as the reading's own utterance and nothing of the confirmation is left waiting
 * to be said. The stand-in queue below renders each line once, when the test sends it, and drops
 * a render that fails or has no words, as the real queue does.
 */

const GUARD_MS = 300;
const QUIET_MS = 1_500;
const DRAFT_LIFE_MS = 45_000;
const READBACK = 'Ask the cashier to change two packets to one? Press 1 after the prompt.';
const WITHHELD = 'The request cannot be read back now. Nothing was sent.';

interface Line {
  readonly id: UtteranceId;
  readonly utterance: Utterance;
  /** Taken off the queue: sent, dropped or cancelled. */
  done: boolean;
}

interface Rig {
  readonly gate: CallConsentGate;
  readonly scheduler: FakeScheduler;
  readonly tracker: ScriptedPlaybackTracker;
  readonly lines: Line[];
  /** How each confirmation ended, in order: `consented` or the reason. */
  readonly endings: string[];
  /** What the request's readback renders now: anything, to show what counts as words. */
  words: unknown;
  /** How many times the request was asked for the words in place of a reading. */
  asked: number;
  readonly request: (overrides?: Partial<ConfirmationRequest>) => ConfirmationRequest;
  /** The lines still waiting to be sent, oldest first. */
  readonly waiting: () => UtteranceId[];
  /**
   * Sends a waiting line as the queue does: renders it once, hands it to the tracker when it has
   * words, and gives what it rendered. A render that throws is dropped, and the error is thrown.
   */
  readonly send: (id: UtteranceId) => unknown;
  /** Renders a line once more, as no queue does, and gives what it rendered. */
  readonly renderAgain: (id: UtteranceId) => unknown;
  /** The texts the tracker was handed as sent, oldest first. */
  readonly sent: () => string[];
  readonly current: () => Confirmation;
}

interface RigOptions {
  /** A queue that renders a line inside `say`, before the gate knows its utterance. */
  readonly renderInSay?: boolean;
}

function rig(options: RigOptions = {}): Rig {
  const scheduler = createFakeScheduler(1_000_000);
  const tracker = createScriptedPlaybackTracker();
  const lines: Line[] = [];
  const endings: string[] = [];
  let count = 0;

  const gate = createGate({
    call: CallHandleSchema.parse('withheld-call'),
    clock: scheduler,
    scheduler,
    guardMs: GUARD_MS,
    quietMs: QUIET_MS,
    tracker,
    speech: {
      say(utterance: Utterance): UtteranceId {
        count += 1;
        const id = `u${String(count)}` as UtteranceId;
        lines.push({ id, utterance, done: false });
        if (options.renderInSay === true) utterance.render();
        return id;
      },
      cancel(id: UtteranceId): boolean {
        const line = lines.find((item) => item.id === id);
        if (line === undefined || line.done) return false;
        line.done = true;
        return true;
      },
    },
    prompts: {
      consentUncertain: () => 'Nothing was sent. I will read it again.',
      answerNotCounted: () => 'Nothing was sent yet.',
      answerTooEarly: () => 'That came too early.',
      readbackStopped: () => 'Nothing was sent. Press 7, 2 or the hash key.',
    },
    effects: {
      consented: () => endings.push('consented'),
      ended: (_confirmation, reason) => endings.push(reason),
    },
  });

  const lineOf = (id: UtteranceId): Line => {
    const line = lines.find((item) => item.id === id);
    if (line === undefined) throw new Error('unknown utterance');
    return line;
  };

  const r: Rig = {
    gate,
    scheduler,
    tracker,
    lines,
    endings,
    words: READBACK,
    asked: 0,
    request: (overrides = {}) => ({
      subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
      targetVersion: VersionSchema.parse(5),
      currentTargetVersion: () => VersionSchema.parse(5),
      readback: () => r.words as string,
      readbackWithheld: () => {
        r.asked += 1;
        return WITHHELD;
      },
      expiresAt: scheduler.now() + DRAFT_LIFE_MS,
      ...overrides,
    }),
    waiting: () => lines.filter((line) => !line.done).map((line) => line.id),
    send(id) {
      const line = lineOf(id);
      if (line.done) throw new Error('that line is not waiting');
      line.done = true;
      const text: unknown = line.utterance.render();
      if (typeof text === 'string' && text.length > 0) {
        tracker.utteranceSent({
          id,
          priority: line.utterance.priority,
          text,
          sentAt: scheduler.now(),
        });
      }
      return text;
    },
    renderAgain: (id) => lineOf(id).utterance.render(),
    sent: () => tracker.sent().map((utterance) => utterance.text),
    current() {
      const pending = gate.pending();
      if (pending === null) throw new Error('nothing pending');
      return pending;
    },
  };
  return r;
}

/** The reading the pending confirmation waits on; fails the test when none is in flight. */
function inFlight(r: Rig): UtteranceId {
  const id = r.current().utteranceId;
  if (id === null) throw new Error('no reading in flight');
  return id;
}

/** Plays the reading in flight to the end and waits out the guard window: the gate is armed. */
function playOut(r: Rig, reading: UtteranceId): void {
  r.tracker.finish(reading);
  r.scheduler.advanceBy(GUARD_MS);
  expect(r.current().state).toBe('armed');
}

describe('[T06] consent gate: the words in place of a reading with no words go out as that reading', () => {
  it('[T06] consent gate: the words are rendered in place of the reading when it is sent, as the same utterance, so no readback is in flight and nothing of the confirmation waits to be said', () => {
    const r = rig();
    r.words = '';
    const reading = r.gate.begin(r.request()).utteranceId;
    if (reading === null) throw new Error('no reading was queued');
    expect(r.waiting()).toEqual([reading]);

    expect(r.send(reading)).toBe(WITHHELD);
    expect(r.tracker.sent().map((utterance) => utterance.id)).toEqual([reading]);
    expect(r.sent()).toEqual([WITHHELD]);
    expect(r.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
    expect(r.waiting()).toEqual([]);
    expect(r.scheduler.pendingCount()).toBe(1);
  });

  it('[T06] consent gate: the request is asked for those words once for each reading that renders to no words, never for a reading with words, a reading it no longer waits on, or a second rendering', () => {
    const r = rig();
    r.words = '';
    r.gate.begin(r.request());
    const first = inFlight(r);
    r.send(first);
    expect(r.asked).toBe(1);
    expect(r.renderAgain(first)).toBe('');
    expect(r.asked).toBe(1);

    expect(r.gate.key('7')).toBe('repeating');
    const second = inFlight(r);
    expect(r.send(second)).toBe(WITHHELD);
    expect(r.asked).toBe(2);

    r.words = READBACK;
    expect(r.gate.key('7')).toBe('repeating');
    const third = inFlight(r);
    expect(r.send(third)).toBe(READBACK);
    expect(r.asked).toBe(2);

    r.words = '';
    for (const id of [first, second, third]) expect(r.renderAgain(id)).toBe('');
    expect(r.asked).toBe(2);
    expect(r.current()).toMatchObject({ state: 'reading', utteranceId: third });
    playOut(r, third);
    expect(r.gate.key('1')).toBe('consented');
    expect(r.endings).toEqual(['consented']);
  });

  it('[T06] consent gate: when those words throw, are not a string or are empty, nothing is said in place of the reading, and it is still no reading: 7 reads it again', () => {
    const words: readonly (() => string)[] = [
      () => {
        throw new Error('the words failed');
      },
      () => 42 as unknown as string,
      () => '',
    ];
    for (const readbackWithheld of words) {
      const r = rig();
      r.words = '';
      r.gate.begin(r.request({ readbackWithheld }));
      const reading = inFlight(r);
      expect(r.send(reading)).toBe('');
      expect(r.sent()).toEqual([]);
      expect(r.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });

      r.words = READBACK;
      expect(r.gate.key('7')).toBe('repeating');
      const again = inFlight(r);
      expect(r.send(again)).toBe(READBACK);
      playOut(r, again);
      expect(r.gate.key('1')).toBe('consented');
    }
  });

  it('[T06] consent gate: a request without such words gets nothing said in place of a reading with no words, and the reading is still no reading', () => {
    const r = rig();
    r.gate.begin({
      subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-b') },
      targetVersion: VersionSchema.parse(5),
      currentTargetVersion: () => VersionSchema.parse(5),
      readback: () => '',
      expiresAt: r.scheduler.now() + DRAFT_LIFE_MS,
    });
    const reading = inFlight(r);
    expect(r.send(reading)).toBe('');
    expect(r.sent()).toEqual([]);
    expect(r.current()).toMatchObject({ state: 'reading', utteranceId: null });
    expect(r.gate.key('5')).toBe('discarded');
    expect(r.gate.key('7')).toBe('repeating');
  });

  it('[T06] consent gate: a readback that renders anything but a string that is not empty has no words, as one that renders an empty string', () => {
    for (const words of [undefined, null, 7, {}, '']) {
      const r = rig();
      r.words = words;
      r.gate.begin(r.request());
      const reading = inFlight(r);
      expect(r.send(reading)).toBe(WITHHELD);
      expect(r.current()).toMatchObject({ state: 'reading', utteranceId: null });
      expect(r.asked).toBe(1);
    }
  });
});

describe('[T06] consent gate: only the first rendering of the reading it waits on, once queued, can be no reading', () => {
  it('[T06] consent gate: a reading whose first rendering throws stays the reading it waits on, as for any render that fails; the error reaches the queue and no words are asked for', () => {
    const r = rig();
    r.gate.begin(
      r.request({
        readback: () => {
          throw new Error('the readback failed');
        },
      }),
    );
    const reading = inFlight(r);
    expect(() => r.send(reading)).toThrow('the readback failed');
    expect(r.asked).toBe(0);
    expect(r.current()).toMatchObject({ state: 'reading', utteranceId: reading });
  });

  it('[T06] consent gate: a reading rendered inside the queue’s say, before the gate knows its utterance, changes nothing, even with no words', () => {
    const r = rig({ renderInSay: true });
    r.words = '';
    const opened = r.gate.begin(r.request());
    expect(opened.utteranceId).not.toBeNull();
    expect(r.asked).toBe(0);
    expect(r.current()).toMatchObject({ state: 'reading', utteranceId: opened.utteranceId });
  });

  it('[T06] consent gate: a rendering with no words that ends the confirmation from inside asks for no words, says nothing in place of the reading, and the confirmation is reported ended once', () => {
    const r = rig();
    r.gate.begin(
      r.request({
        readback: () => {
          r.gate.end('paused');
          return '';
        },
      }),
    );
    const reading = inFlight(r);
    expect(r.send(reading)).toBe('');
    expect(r.asked).toBe(0);
    expect(r.endings).toEqual(['paused']);
    expect(r.gate.pending()).toBeNull();
    expect(r.waiting()).toEqual([]);
  });

  it('[T06] consent gate: a rendering with no words that opens a new confirmation from inside leaves the new one’s reading in flight, and asks for no words for the old one', () => {
    const r = rig();
    let opened = false;
    r.gate.begin(
      r.request({
        readback: () => {
          if (!opened) {
            opened = true;
            r.gate.begin(r.request({ readback: () => READBACK }));
          }
          return '';
        },
      }),
    );
    const old = inFlight(r);
    expect(r.send(old)).toBe('');
    expect(r.asked).toBe(0);
    expect(r.endings).toEqual(['replaced']);
    const reading = inFlight(r);
    expect(reading).not.toBe(old);
    expect(r.send(reading)).toBe(READBACK);
    playOut(r, reading);
    expect(r.gate.key('1')).toBe('consented');
  });
});
