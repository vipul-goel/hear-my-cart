import { describe, expect, it } from 'vitest';

import {
  MAX_INTERRUPTED_READBACKS,
  type ScriptedPlaybackTracker,
  type UtteranceId,
} from '../../../src/voice/session/index.js';
import {
  GUARD_MS,
  HOLD_WAIT_MS,
  INTERRUPT_MESSAGE,
  QUESTION,
  QUIET_MS,
  READBACK_A,
  START_MS,
  STOPPED_LINE,
  arm,
  finishReadback,
  interruptCall,
  interruptReadbacksAlone,
  openDraftA,
  openPausedKeypadRequest,
  pendingOf,
  press,
  promptMessage,
  readbackInFlight,
  scriptedHarness,
  settle,
  speak,
  speakOverReadbacks,
  utteranceOver,
  type Harness,
} from './consent-harness.js';

/*
 * When an interrupted readback is read again. The platform reports the start of caller speech at
 * once (an `interrupt`) and the finished utterance only when it is complete (a final prompt), so
 * after a sign that the caller is speaking the readback waits for the end of the utterance, up to
 * the hold limit; after the final prompt it waits the quiet window. Times below are counted from
 * the moment the first readback was sent.
 */

type Scripted = Harness<ScriptedPlaybackTracker>;

type CallerInput = 'interrupt' | 'partial prompt' | 'final prompt' | 'tracker cut-off';

function deliver(h: Scripted, input: CallerInput, first: UtteranceId): void {
  switch (input) {
    case 'interrupt':
      h.session.onMessage(INTERRUPT_MESSAGE);
      break;
    case 'partial prompt':
      h.session.onMessage(promptMessage('what is', false));
      break;
    case 'final prompt':
      h.session.onMessage(promptMessage(QUESTION, true));
      break;
    case 'tracker cut-off':
      h.tracker.interrupt(first);
      break;
  }
  settle(h);
}

interface WorkedTime {
  readonly name: string;
  /** Caller input, each at a time after the first readback was sent. */
  readonly inputs: readonly (readonly [number, CallerInput])[];
  /** When the readback is read again, after the first readback was sent. */
  readonly replayAt: number;
}

const WORKED_TIMES: readonly WorkedTime[] = [
  {
    name: 'an interrupt at 1000 ms and nothing else',
    inputs: [[1000, 'interrupt']],
    replayAt: 1000 + HOLD_WAIT_MS,
  },
  {
    name: 'an interrupt at 1000 ms and a final prompt at 3500 ms',
    inputs: [
      [1000, 'interrupt'],
      [3500, 'final prompt'],
    ],
    replayAt: 3500 + QUIET_MS,
  },
  {
    name: 'a final prompt at 1000 ms only',
    inputs: [[1000, 'final prompt']],
    replayAt: 1000 + QUIET_MS,
  },
  {
    name: 'an interrupt at 1000 ms, partial prompts at 1500 and 2000 ms and a final prompt at 2500 ms',
    inputs: [
      [1000, 'interrupt'],
      [1500, 'partial prompt'],
      [2000, 'partial prompt'],
      [2500, 'final prompt'],
    ],
    replayAt: 2500 + QUIET_MS,
  },
  {
    name: 'a final prompt at 1000 ms and an interrupt at 1200 ms',
    inputs: [
      [1000, 'final prompt'],
      [1200, 'interrupt'],
    ],
    replayAt: 1200 + HOLD_WAIT_MS,
  },
  {
    name: 'the tracker reporting the readback cut off at 1000 ms and nothing else',
    inputs: [[1000, 'tracker cut-off']],
    replayAt: 1000 + HOLD_WAIT_MS,
  },
];

describe('[T06] consent gate: when an interrupted readback is read again', () => {
  for (const { name, inputs, replayAt } of WORKED_TIMES) {
    it(`[T06] ${name}: one interruption, nothing read in between, and the replay at ${String(replayAt)} ms exactly`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      const first = readbackInFlight(h);
      expect(h.tracker.lastSent()?.sentAt).toBe(START_MS);
      const before = h.port.messages.length;

      for (const [at, input] of inputs) {
        h.scheduler.advanceTo(START_MS + at);
        deliver(h, input, first);
        const pending = pendingOf(h);
        expect(pending.interruptions, `after the ${input} at ${String(at)} ms`).toBe(1);
        expect(pending.utteranceId, `after the ${input} at ${String(at)} ms`).toBeNull();
      }

      h.scheduler.advanceTo(START_MS + replayAt - 1);
      expect(h.port.texts(before)).toEqual([]);
      let pending = pendingOf(h);
      expect(pending.state).toBe('reading');
      expect(pending.utteranceId).toBeNull();
      expect(pending.interruptions).toBe(1);

      h.scheduler.advanceBy(1);
      expect(h.port.texts(before)).toEqual([READBACK_A]);
      pending = pendingOf(h);
      expect(pending.id).toBe(opened.id);
      expect(pending.state).toBe('reading');
      expect(pending.interruptions).toBe(1);
      expect(pending.utteranceId).not.toBeNull();
      expect(pending.utteranceId).not.toBe(first);
      const replay = pending.utteranceId;

      // No wait that an earlier input started ends later with another replay.
      const lastAt = Math.max(...inputs.map(([at]) => at));
      h.scheduler.advanceTo(START_MS + lastAt + HOLD_WAIT_MS + QUIET_MS);
      expect(h.port.texts(before)).toEqual([READBACK_A]);
      pending = pendingOf(h);
      expect(pending.utteranceId).toBe(replay);
      expect(pending.interruptions).toBe(1);
      expect(h.flow.consents).toEqual([]);
      expect(h.flow.endings).toEqual([]);
    });
  }

  it('[T06] an interrupt, silence longer than the quiet window, then the final prompt: one interruption, and nothing is read before the utterance ended', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    const before = h.port.messages.length;
    h.scheduler.advanceBy(500);

    interruptCall(h);
    const silence = QUIET_MS * 2;
    expect(silence).toBeLessThan(HOLD_WAIT_MS);
    h.scheduler.advanceBy(silence);
    expect(h.port.texts(before)).toEqual([]);
    expect(pendingOf(h).interruptions).toBe(1);

    speak(h, QUESTION, true);
    expect(h.flow.speeches).toEqual([QUESTION]);
    let pending = pendingOf(h);
    expect(pending.interruptions).toBe(1);
    expect(pending.utteranceId).toBeNull();

    h.scheduler.advanceBy(QUIET_MS - 1);
    expect(h.port.texts(before)).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.port.texts(before)).toEqual([READBACK_A]);
    pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.interruptions).toBe(1);
    expect(pending.utteranceId).not.toBeNull();
    expect(h.port.count(STOPPED_LINE)).toBe(0);
    expect(h.flow.endings).toEqual([]);
  });
});

/** Two ways the caller interrupts a readback three times, and how long the last wait lasts. */
const THREE_TIMES = [
  {
    way: 'three caller utterances, each an interrupt and then a final prompt,',
    repeat: speakOverReadbacks,
    last: (h: Scripted) => {
      utteranceOver(h);
    },
    wait: QUIET_MS,
  },
  {
    way: 'three lone interrupt messages',
    repeat: interruptReadbacksAlone,
    last: (h: Scripted) => {
      interruptCall(h);
    },
    wait: HOLD_WAIT_MS,
  },
] as const;

describe('[T06] consent gate: three interrupted readbacks, however each is reported', () => {
  for (const { way, repeat, last, wait } of THREE_TIMES) {
    it(`[T06] ${way} give the stopped line once, at the end of the last wait, with three interruptions and no fourth readback`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      repeat(h, MAX_INTERRUPTED_READBACKS - 1);
      expect(h.port.count(READBACK_A)).toBe(MAX_INTERRUPTED_READBACKS);
      expect(pendingOf(h).interruptions).toBe(MAX_INTERRUPTED_READBACKS - 1);

      readbackInFlight(h);
      h.scheduler.advanceBy(100);
      last(h);
      expect(pendingOf(h).interruptions).toBe(MAX_INTERRUPTED_READBACKS);
      h.scheduler.advanceBy(wait - 1);
      expect(h.port.count(STOPPED_LINE)).toBe(0);
      h.scheduler.advanceBy(1);
      expect(h.port.count(STOPPED_LINE)).toBe(1);

      h.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
      expect(h.port.count(STOPPED_LINE)).toBe(1);
      expect(h.port.count(READBACK_A)).toBe(MAX_INTERRUPTED_READBACKS);
      const pending = pendingOf(h);
      expect(pending.id).toBe(opened.id);
      expect(pending.state).toBe('reading');
      expect(pending.utteranceId).toBeNull();
      expect(pending.interruptions).toBe(MAX_INTERRUPTED_READBACKS);
      expect(h.flow.consents).toEqual([]);
      expect(h.flow.endings).toEqual([]);
    });

    it(`[T06] after ${way}, 7 reads the request again and only a fresh 1 after it finished plus the guard consents once`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      repeat(h, MAX_INTERRUPTED_READBACKS);
      expect(h.port.count(STOPPED_LINE)).toBe(1);

      press(h, '7');
      expect(h.flow.keys).toEqual([]);
      expect(h.port.count(READBACK_A)).toBe(MAX_INTERRUPTED_READBACKS + 1);
      readbackInFlight(h);
      expect(pendingOf(h).state).toBe('reading');

      press(h, '1');
      expect(h.flow.consents).toEqual([]);
      h.scheduler.advanceBy(2000);
      finishReadback(h);
      h.scheduler.advanceBy(GUARD_MS - 1);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
      h.scheduler.advanceBy(1);
      press(h, '1');
      expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
      expect(h.flow.endings).toEqual([]);
    });

    it(`[T06] after ${way}, 2 cancels the draft and a later 1 sends nothing`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      repeat(h, MAX_INTERRUPTED_READBACKS);
      expect(h.port.count(STOPPED_LINE)).toBe(1);

      press(h, '2');
      expect(h.flow.reasons()).toEqual(['cancelled']);
      expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
      expect(h.session.gate.pending()).toBeNull();
      expect(h.flow.keys).toEqual([]);

      press(h, '1');
      h.scheduler.advanceBy(GUARD_MS);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
    });
  }
});

describe('[T06] consent gate: keys and a late finish during the hold wait', () => {
  it('[T06] 1 and 7 during the hold wait are discarded, * reaches the flow, and the replay still comes when the hold wait runs out', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    const first = readbackInFlight(h);
    const before = h.port.messages.length;
    h.scheduler.advanceBy(500);
    interruptCall(h);
    const interruptedAt = h.scheduler.now();

    h.scheduler.advanceBy(1000);
    press(h, '1', '7', '*');
    expect(h.flow.keys).toEqual(['*']);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toEqual([]);
    expect(h.port.texts(before)).toEqual([]);
    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.utteranceId).toBeNull();
    expect(pending.interruptions).toBe(1);

    // The lost readback finishing late, plus the guard window, arms nothing.
    h.tracker.finish(first);
    h.scheduler.advanceBy(GUARD_MS);
    expect(pendingOf(h).state).toBe('reading');
    press(h, '1');
    expect(h.flow.consents).toEqual([]);

    h.scheduler.advanceTo(interruptedAt + HOLD_WAIT_MS - 1);
    expect(h.port.texts(before)).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.port.texts(before)).toEqual([READBACK_A]);

    arm(h);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
    expect(h.flow.keys).toEqual(['*']);
  });

  it('[T06] 2 during the hold wait cancels the draft at once: the readback is never read again and a later 1 sends nothing', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    const first = readbackInFlight(h);
    const before = h.port.messages.length;
    h.scheduler.advanceBy(500);
    interruptCall(h);

    h.scheduler.advanceBy(1000);
    press(h, '2');
    expect(h.flow.reasons()).toEqual(['cancelled']);
    expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
    expect(h.flow.gateKeys).toEqual(['cancelled']);
    expect(h.flow.keys).toEqual([]);
    expect(h.session.gate.pending()).toBeNull();

    // The lost readback finishing late, and the end of the hold wait, bring nothing back.
    h.tracker.finish(first);
    h.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
    expect(h.port.texts(before)).toEqual([]);
    press(h, '1');
    h.scheduler.advanceBy(GUARD_MS);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toHaveLength(1);
  });

  it('[T06] a draft that expires during the hold wait is not read again when the wait would have ended', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    h.scheduler.advanceTo(opened.expiresAt - 1000);
    interruptCall(h);
    const readbacks = h.port.count(READBACK_A);

    h.scheduler.advanceTo(opened.expiresAt);
    expect(h.flow.reasons()).toEqual(['expired']);
    h.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
    expect(h.port.count(READBACK_A)).toBe(readbacks);
    expect(h.port.count(STOPPED_LINE)).toBe(0);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
  });
});

describe('[T06] consent gate: the replay wait while speech is paused', () => {
  it('[T06] while paused, an interrupt loses the readback once; partial and final prompts after it are dropped and neither shorten nor restart the wait', () => {
    const h = openPausedKeypadRequest();
    const opened = pendingOf(h);
    const first = readbackInFlight(h);
    const before = h.port.messages.length;
    h.scheduler.advanceBy(300);

    interruptCall(h);
    const interruptedAt = h.scheduler.now();
    expect(pendingOf(h).interruptions).toBe(1);
    h.scheduler.advanceBy(500);
    speak(h, 'what is', false);
    h.scheduler.advanceBy(500);
    speak(h, QUESTION, true);
    expect(h.flow.speeches).toEqual([]);
    let pending = pendingOf(h);
    expect(pending.interruptions).toBe(1);
    expect(pending.utteranceId).toBeNull();

    // A final prompt that counted would end the wait one quiet window after it.
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.port.texts(before)).toEqual([]);
    h.scheduler.advanceTo(interruptedAt + HOLD_WAIT_MS - 1);
    expect(h.port.texts(before)).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.port.texts(before)).toEqual([READBACK_A]);
    pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.interruptions).toBe(1);
    expect(pending.utteranceId).not.toBeNull();
    expect(pending.utteranceId).not.toBe(first);

    arm(h);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });

  it('[T06] while paused, a second interrupt during the wait is not another interruption and starts the wait again', () => {
    const h = openPausedKeypadRequest();
    const before = h.port.messages.length;
    h.scheduler.advanceBy(300);

    interruptCall(h);
    const firstAt = h.scheduler.now();
    h.scheduler.advanceBy(2000);
    interruptCall(h);
    const secondAt = h.scheduler.now();
    expect(pendingOf(h).interruptions).toBe(1);

    h.scheduler.advanceTo(firstAt + HOLD_WAIT_MS);
    expect(h.port.texts(before)).toEqual([]);
    h.scheduler.advanceTo(secondAt + HOLD_WAIT_MS - 1);
    expect(h.port.texts(before)).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.port.texts(before)).toEqual([READBACK_A]);
    expect(pendingOf(h).interruptions).toBe(1);
    expect(h.flow.speeches).toEqual([]);
  });
});
