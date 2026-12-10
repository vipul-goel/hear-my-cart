import { CallHandleSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  INTERRUPTION_SIGNALS,
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  createConsentGate,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
  type Confirmation,
  type ConfirmationEndReason,
  type ConsentGate,
  type ExternalEndReason,
  type GateKeyResult,
  type InterruptionSignal,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type SpeechQueue,
  type Utterance,
  type UtteranceId,
} from '../../../src/voice/session/index.js';
import { DTMF_KEYS, type DtmfKey } from '../../../src/voice/twilio/types.js';
import {
  GUARD_MS,
  HOLD_WAIT_MS,
  PROMPTS,
  QUIET_MS,
  READBACK_A,
  READBACK_B,
  START_MS,
  STOPPED_LINE,
  UNCERTAIN_LINE,
  draftRequest,
  target,
  type Target,
} from './consent-harness.js';

/*
 * The gate on its own, with a stand-in speech queue that, like the real one, sends each utterance
 * when the timers due at the current instant run and reports it to the tracker as sent.
 */

interface Said {
  readonly id: UtteranceId;
  readonly text: string;
}

interface Rig {
  readonly scheduler: FakeScheduler;
  readonly gate: ConsentGate;
  readonly line: Target;
  /** Every utterance the gate asked for, in order, sent or not. */
  readonly requested: UtteranceId[];
  /** Every utterance sent, in order. */
  readonly said: Said[];
  readonly consents: Confirmation[];
  readonly endings: { confirmation: Confirmation; reason: ConfirmationEndReason }[];
}

function rig(tracker: PlaybackTracker): Rig {
  const scheduler = createFakeScheduler(START_MS);
  const requested: UtteranceId[] = [];
  const said: Said[] = [];
  const unsent = new Map<UtteranceId, Utterance>();
  let next = 0;
  const speech: Pick<SpeechQueue, 'say' | 'cancel'> = {
    say(utterance: Utterance): UtteranceId {
      next += 1;
      const id = `utterance${String(next)}` as UtteranceId;
      requested.push(id);
      unsent.set(id, utterance);
      scheduler.schedule(0, () => {
        if (!unsent.delete(id)) return;
        const text = utterance.render();
        said.push({ id, text });
        tracker.utteranceSent({ id, priority: utterance.priority, text, sentAt: scheduler.now() });
      });
      return id;
    },
    cancel(id: UtteranceId): boolean {
      return unsent.delete(id);
    },
  };
  const consents: Confirmation[] = [];
  const endings: Rig['endings'] = [];
  const gate = createConsentGate({
    call: CallHandleSchema.parse('specGateCall'),
    clock: scheduler,
    scheduler,
    guardMs: GUARD_MS,
    quietMs: QUIET_MS,
    tracker,
    speech,
    prompts: PROMPTS,
    effects: {
      consented: (confirmation) => {
        consents.push(confirmation);
      },
      ended: (confirmation, reason) => {
        endings.push({ confirmation, reason });
      },
    },
  });
  return { scheduler, gate, line: target(), requested, said, consents, endings };
}

function begin(r: Rig, readback = READBACK_A): Confirmation {
  const opened = r.gate.begin(draftRequest(r.scheduler, { readback, target: r.line }));
  r.scheduler.advanceBy(0);
  return opened;
}

function inFlight(r: Rig): UtteranceId {
  const id = r.gate.pending()?.utteranceId ?? null;
  if (id === null) throw new Error('No readback is in flight.');
  return id;
}

const STATES = [
  'nothing pending',
  'readback in flight, playback unknown',
  'readback playing',
  'readback finished, guard window',
  'wait after an interruption',
  'replays stopped',
  'armed',
] as const;
type State = (typeof STATES)[number];

function into(state: State): Rig {
  if (state === 'nothing pending') return rig(createScriptedPlaybackTracker());
  if (state === 'readback in flight, playback unknown') {
    const r = rig(createFailClosedPlaybackTracker());
    begin(r);
    r.scheduler.advanceBy(2000);
    return r;
  }
  const tracker: ScriptedPlaybackTracker = createScriptedPlaybackTracker();
  const r = rig(tracker);
  begin(r);
  switch (state) {
    case 'readback playing':
      r.scheduler.advanceBy(500);
      break;
    case 'readback finished, guard window':
      tracker.finish(inFlight(r));
      r.scheduler.advanceBy(GUARD_MS / 2);
      break;
    case 'wait after an interruption':
      r.scheduler.advanceBy(500);
      r.gate.interrupted();
      break;
    case 'replays stopped':
      // With no signal given the caller may still be speaking: each replay waits out the hold.
      for (let round = 0; round < MAX_INTERRUPTED_READBACKS; round += 1) {
        r.scheduler.advanceBy(100);
        r.gate.interrupted();
        r.scheduler.advanceBy(HOLD_WAIT_MS);
      }
      expect(r.said.map((said) => said.text)).toEqual([
        READBACK_A,
        READBACK_A,
        READBACK_A,
        STOPPED_LINE,
      ]);
      break;
    case 'armed':
      tracker.finish(inFlight(r));
      r.scheduler.advanceBy(GUARD_MS);
      expect(r.gate.pending()?.state).toBe('armed');
      break;
  }
  return r;
}

/** The gate's answer to each key in each state. */
function expectedResult(state: State, key: DtmfKey): GateKeyResult {
  if (state === 'nothing pending') return 'not-pending';
  if (key === '*') return 'released';
  // 2 cancels at any time while a confirmation is pending, before the gate arms as well as after.
  if (key === '2') return 'cancelled';
  switch (state) {
    case 'readback in flight, playback unknown':
      return 'reprompted';
    case 'readback playing':
    case 'readback finished, guard window':
    case 'wait after an interruption':
      return 'discarded';
    case 'replays stopped':
      // `#` opens the keypad menu; every digit other than 2 and 7 does nothing.
      if (key === '#') return 'released';
      if (key === '7') return 'repeating';
      return 'discarded';
    case 'armed':
      if (key === '1') return 'consented';
      if (key === '7') return 'repeating';
      return 'ignored';
  }
}

describe('[T06] consent gate on its own: what each key does in each state', () => {
  for (const state of STATES) {
    for (const key of DTMF_KEYS) {
      const expected = expectedResult(state, key);
      it(`[T06] ${state}: key ${key} is ${expected}`, () => {
        const r = into(state);
        const before = r.gate.pending();
        const saidBefore = r.said.length;

        expect(r.gate.key(key)).toBe(expected);
        r.scheduler.advanceBy(0);
        const spoken = r.said.slice(saidBefore).map((said) => said.text);

        switch (expected) {
          case 'not-pending':
            expect(r.gate.pending()).toBeNull();
            expect(spoken).toEqual([]);
            break;
          case 'consented':
            expect(r.consents.map((confirmation) => confirmation.id)).toEqual([before?.id]);
            expect(r.endings).toEqual([]);
            expect(r.gate.pending()).toBeNull();
            expect(r.gate.key('1')).toBe('not-pending');
            break;
          case 'cancelled':
            expect(r.endings.map((ending) => ending.reason)).toEqual(['cancelled']);
            expect(r.consents).toEqual([]);
            expect(r.gate.pending()).toBeNull();
            expect(r.gate.key('1')).toBe('not-pending');
            // No re-prompt and nothing read again, also when playback is unknown.
            expect(spoken).toEqual([]);
            break;
          case 'reprompted':
            expect(spoken).toEqual([UNCERTAIN_LINE, READBACK_A]);
            expect(r.gate.pending()?.interruptions).toBe(0);
            expect(r.gate.pending()?.utteranceId).toBe(r.said.at(-1)?.id);
            break;
          case 'repeating':
            expect(spoken).toEqual([READBACK_A]);
            expect(r.gate.pending()?.state).toBe('reading');
            expect(r.gate.pending()?.utteranceId).toBe(r.said.at(-1)?.id);
            expect(r.gate.pending()?.interruptions).toBe(before?.interruptions);
            break;
          case 'discarded':
          case 'ignored':
          case 'released':
            expect(spoken).toEqual([]);
            expect(r.gate.pending()).toEqual(before);
            break;
          case 'stale':
          case 'held':
            throw new Error('No state in this table leads to a stale or a held key.');
        }
        if (expected !== 'consented') expect(r.consents).toEqual([]);
      });
    }
  }
});

describe('[T06] consent gate on its own: opening, binding and ending', () => {
  it('[T06] begin opens a reading confirmation whose snapshot already names its readback', () => {
    const r = rig(createScriptedPlaybackTracker());
    const opened = r.gate.begin(
      draftRequest(r.scheduler, { readback: READBACK_A, target: r.line }),
    );

    expect(opened.state).toBe('reading');
    expect(opened.interruptions).toBe(0);
    expect(opened.call).toBe('specGateCall');
    expect(opened.targetVersion).toBe(4);
    expect(opened.utteranceId).toBe(r.requested[0]);
    r.scheduler.advanceBy(0);
    expect(r.said).toEqual([{ id: opened.utteranceId, text: READBACK_A }]);
    expect(r.gate.pending()?.id).toBe(opened.id);
  });

  it('[T06] begin while a confirmation is pending ends it as replaced first', () => {
    const r = rig(createScriptedPlaybackTracker());
    const first = begin(r);
    const second = begin(r, READBACK_B);

    expect(r.endings.map((ending) => ending.reason)).toEqual(['replaced']);
    expect(r.endings[0]?.confirmation.id).toBe(first.id);
    expect(second.id).not.toBe(first.id);
    expect(r.gate.pending()?.id).toBe(second.id);
    expect(r.said.at(-1)?.text).toBe(READBACK_B);
  });

  it('[T06] begin during the wait after an interruption ends the waiting confirmation as replaced', () => {
    const r = rig(createScriptedPlaybackTracker());
    const first = begin(r);
    r.gate.interrupted();
    const second = begin(r, READBACK_B);

    expect(r.endings.map((ending) => ending.reason)).toEqual(['replaced']);
    expect(r.endings[0]?.confirmation.id).toBe(first.id);
    r.scheduler.advanceBy(QUIET_MS * 2);
    expect(r.said.map((said) => said.text)).toEqual([READBACK_A, READBACK_B]);
    expect(r.gate.pending()?.id).toBe(second.id);
    expect(r.gate.pending()?.interruptions).toBe(0);
  });

  it('[T06] an armed 1 with a changed target version is stale and ends the confirmation as targetChanged', () => {
    const tracker = createScriptedPlaybackTracker();
    const r = rig(tracker);
    begin(r);
    tracker.finish(inFlight(r));
    r.scheduler.advanceBy(GUARD_MS);

    r.line.version = 7;
    expect(r.gate.key('1')).toBe('stale');
    expect(r.endings.map((ending) => ending.reason)).toEqual(['targetChanged']);
    expect(r.consents).toEqual([]);
    expect(r.gate.key('1')).toBe('not-pending');
  });

  it('[T06] an armed 1 one millisecond before expiry consents; at expiry the confirmation has expired', () => {
    for (const late of [false, true]) {
      const tracker = createScriptedPlaybackTracker();
      const r = rig(tracker);
      const opened = begin(r);
      tracker.finish(inFlight(r));
      r.scheduler.advanceTo(opened.expiresAt - (late ? 0 : 1));

      if (late) {
        expect(r.endings.map((ending) => ending.reason)).toEqual(['expired']);
        expect(r.gate.key('1')).toBe('not-pending');
        expect(r.consents).toEqual([]);
      } else {
        expect(r.gate.key('1')).toBe('consented');
        expect(r.endings).toEqual([]);
      }
    }
  });

  it('[T06] a key at the instant the guard ends is handled as armed even before any timer of the gate due then has run', () => {
    const tracker = createScriptedPlaybackTracker();
    const r = rig(tracker);
    begin(r);
    const results: GateKeyResult[] = [];
    // Both timers are set before the finish, so each runs ahead of any timer the gate sets at the
    // finish for the same instant.
    r.scheduler.schedule(GUARD_MS - 1, () => {
      results.push(r.gate.key('1'));
    });
    r.scheduler.schedule(GUARD_MS, () => {
      results.push(r.gate.key('1'));
    });
    tracker.finish(inFlight(r));

    r.scheduler.advanceBy(GUARD_MS);
    expect(results).toEqual(['discarded', 'consented']);
    expect(r.consents).toHaveLength(1);
    expect(r.endings).toEqual([]);
  });

  const EXTERNAL: readonly ExternalEndReason[] = [
    'paused',
    'replaced',
    'targetChanged',
    'callEnded',
    'laneReset',
  ];
  for (const reason of EXTERNAL) {
    it(`[T06] end(${reason}) ends the pending confirmation once, and a later 1 is not the gate's`, () => {
      const tracker = createScriptedPlaybackTracker();
      const r = rig(tracker);
      const opened = begin(r);
      tracker.finish(inFlight(r));
      r.scheduler.advanceBy(GUARD_MS);

      r.gate.end(reason);
      r.gate.end(reason);
      expect(r.endings).toHaveLength(1);
      expect(r.endings[0]?.reason).toBe(reason);
      expect(r.endings[0]?.confirmation.id).toBe(opened.id);
      expect(r.gate.pending()).toBeNull();
      expect(r.gate.key('1')).toBe('not-pending');
      expect(r.consents).toEqual([]);
    });
  }

  it('[T06] after consent nothing can end the confirmation: consent and an ending never both happen', () => {
    const tracker = createScriptedPlaybackTracker();
    const r = rig(tracker);
    begin(r);
    tracker.finish(inFlight(r));
    r.scheduler.advanceBy(GUARD_MS);

    expect(r.gate.key('1')).toBe('consented');
    r.gate.end('callEnded');
    r.gate.interrupted();
    r.scheduler.advanceBy(60_000);
    expect(r.consents).toHaveLength(1);
    expect(r.endings).toEqual([]);
  });

  it('[T06] interrupted while nothing is pending does nothing', () => {
    const r = rig(createScriptedPlaybackTracker());
    r.gate.interrupted();
    r.scheduler.advanceBy(QUIET_MS * 2);
    expect(r.said).toEqual([]);
    expect(r.gate.pending()).toBeNull();
  });
});

type Report = (gate: ConsentGate) => void;

/** Each way caller input can be reported to the gate, and how long the wait after it lasts. */
const REPORTS: readonly (readonly [string, Report, number])[] = [
  ['speaking', (gate) => gate.interrupted('speaking'), HOLD_WAIT_MS],
  ['no signal', (gate) => gate.interrupted(), HOLD_WAIT_MS],
  [
    'a value that is not a signal',
    (gate) => gate.interrupted('loud' as unknown as InterruptionSignal),
    HOLD_WAIT_MS,
  ],
  ['utteranceEnded', (gate) => gate.interrupted('utteranceEnded'), QUIET_MS],
];

/** The two signals, and how long the wait after each lasts. */
const SIGNAL_WAITS: readonly (readonly [InterruptionSignal, number])[] = [
  ['speaking', HOLD_WAIT_MS],
  ['utteranceEnded', QUIET_MS],
];

function spokenTexts(r: Rig): string[] {
  return r.said.map((said) => said.text);
}

describe('[T06] consent gate on its own: the wait for the replay after an interruption', () => {
  it('[T06] the signals are speaking and utteranceEnded, and the hold limit is not shorter than the quiet window used in these tests', () => {
    expect(INTERRUPTION_SIGNALS).toEqual(['speaking', 'utteranceEnded']);
    expect(REPLAY_HOLD_LIMIT_MS).toBeGreaterThanOrEqual(QUIET_MS);
    expect(HOLD_WAIT_MS).toBe(REPLAY_HOLD_LIMIT_MS);
  });

  for (const [name, report, wait] of REPORTS) {
    it(`[T06] interrupted with ${name} while reading counts one interruption at once, and the readback is read again ${String(wait)} ms later, not a millisecond earlier`, () => {
      const r = rig(createScriptedPlaybackTracker());
      const opened = begin(r);
      const first = inFlight(r);
      r.scheduler.advanceBy(500);

      report(r.gate);
      let pending = r.gate.pending();
      expect(pending?.id).toBe(opened.id);
      expect(pending?.state).toBe('reading');
      expect(pending?.interruptions).toBe(1);
      expect(pending?.utteranceId).toBeNull();

      r.scheduler.advanceBy(wait - 1);
      expect(spokenTexts(r)).toEqual([READBACK_A]);
      r.scheduler.advanceBy(1);
      expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A]);
      pending = r.gate.pending();
      expect(pending?.id).toBe(opened.id);
      expect(pending?.state).toBe('reading');
      expect(pending?.interruptions).toBe(1);
      expect(pending?.utteranceId).toBe(r.said.at(-1)?.id);
      expect(pending?.utteranceId).not.toBe(first);

      // No timer of the wait reads anything more.
      r.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
      expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A]);
      expect(r.endings).toEqual([]);
      expect(r.consents).toEqual([]);
    });
  }

  it('[T06] further signals while no readback is in flight are not further interruptions, and each starts the wait again', () => {
    const r = rig(createScriptedPlaybackTracker());
    begin(r);
    r.scheduler.advanceBy(500);
    r.gate.interrupted('speaking');

    for (let round = 0; round < 3; round += 1) {
      r.scheduler.advanceBy(1000);
      r.gate.interrupted('speaking');
      expect(r.gate.pending()?.interruptions).toBe(1);
      expect(spokenTexts(r)).toEqual([READBACK_A]);
    }

    r.scheduler.advanceBy(HOLD_WAIT_MS - 1);
    expect(spokenTexts(r)).toEqual([READBACK_A]);
    r.scheduler.advanceBy(1);
    expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A]);
    expect(r.gate.pending()?.interruptions).toBe(1);
  });

  it('[T06] the latest signal decides: speaking and then utteranceEnded end the wait the quiet window after the second', () => {
    const r = rig(createScriptedPlaybackTracker());
    begin(r);
    r.scheduler.advanceBy(500);
    r.gate.interrupted('speaking');
    r.scheduler.advanceBy(1000);
    r.gate.interrupted('utteranceEnded');
    expect(r.gate.pending()?.interruptions).toBe(1);

    r.scheduler.advanceBy(QUIET_MS - 1);
    expect(spokenTexts(r)).toEqual([READBACK_A]);
    r.scheduler.advanceBy(1);
    expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A]);

    // The wait the first signal started does not end later with a second replay.
    r.scheduler.advanceBy(HOLD_WAIT_MS);
    expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A]);
    expect(r.gate.pending()?.interruptions).toBe(1);
  });

  it('[T06] the latest signal decides: utteranceEnded and then speaking end the wait the hold wait after the second', () => {
    const r = rig(createScriptedPlaybackTracker());
    begin(r);
    r.scheduler.advanceBy(500);
    r.gate.interrupted('utteranceEnded');
    r.scheduler.advanceBy(200);
    r.gate.interrupted('speaking');
    const second = r.scheduler.now();
    expect(r.gate.pending()?.interruptions).toBe(1);

    // The quiet window after the first signal passes without a replay.
    r.scheduler.advanceBy(QUIET_MS);
    expect(spokenTexts(r)).toEqual([READBACK_A]);
    r.scheduler.advanceTo(second + HOLD_WAIT_MS - 1);
    expect(spokenTexts(r)).toEqual([READBACK_A]);
    r.scheduler.advanceBy(1);
    expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A]);
    expect(r.gate.pending()?.interruptions).toBe(1);
  });

  it('[T06] the tracker answering interrupted for the readback in flight counts as speaking', () => {
    const tracker = createScriptedPlaybackTracker();
    const r = rig(tracker);
    begin(r);
    r.scheduler.advanceBy(500);

    tracker.interrupt(inFlight(r));
    expect(r.gate.pending()?.interruptions).toBe(1);
    expect(r.gate.pending()?.utteranceId).toBeNull();

    r.scheduler.advanceBy(HOLD_WAIT_MS - 1);
    expect(spokenTexts(r)).toEqual([READBACK_A]);
    r.scheduler.advanceBy(1);
    expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A]);
    expect(r.gate.pending()?.interruptions).toBe(1);
  });

  for (const [signal, wait] of SIGNAL_WAITS) {
    it(`[T06] keys other than 2 during the wait after ${signal} are discarded, 7 included, * is released, and none of them moves the replay`, () => {
      const r = rig(createScriptedPlaybackTracker());
      begin(r);
      r.scheduler.advanceBy(500);
      r.gate.interrupted(signal);
      r.scheduler.advanceBy(100);
      const before = r.gate.pending();

      for (const key of DTMF_KEYS.filter((each) => each !== '2')) {
        expect(r.gate.key(key), `key ${key}`).toBe(key === '*' ? 'released' : 'discarded');
      }
      r.scheduler.advanceBy(0);
      expect(r.gate.pending()).toEqual(before);
      expect(r.endings).toEqual([]);
      expect(r.consents).toEqual([]);

      r.scheduler.advanceBy(wait - 100 - 1);
      expect(spokenTexts(r)).toEqual([READBACK_A]);
      r.scheduler.advanceBy(1);
      expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A]);
    });

    it(`[T06] 2 during the wait after ${signal} cancels the confirmation at once: nothing is said, the readback is never read again, and a later 1 is not the gate's`, () => {
      const r = rig(createScriptedPlaybackTracker());
      const opened = begin(r);
      r.scheduler.advanceBy(500);
      r.gate.interrupted(signal);
      r.scheduler.advanceBy(100);

      expect(r.gate.key('2')).toBe('cancelled');
      expect(r.endings.map((ending) => ending.reason)).toEqual(['cancelled']);
      expect(r.endings[0]?.confirmation.id).toBe(opened.id);
      expect(r.gate.pending()).toBeNull();

      r.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
      expect(spokenTexts(r)).toEqual([READBACK_A]);
      expect(r.gate.key('1')).toBe('not-pending');
      expect(r.consents).toEqual([]);
      expect(r.endings).toHaveLength(1);
    });

    it(`[T06] the third interruption reported with ${signal} gives the stopped line once, ${String(wait)} ms later, and nothing is read`, () => {
      const r = rig(createScriptedPlaybackTracker());
      const opened = begin(r);
      for (let round = 0; round < MAX_INTERRUPTED_READBACKS - 1; round += 1) {
        r.scheduler.advanceBy(100);
        r.gate.interrupted(signal);
        r.scheduler.advanceBy(wait);
      }
      expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A, READBACK_A]);

      r.scheduler.advanceBy(100);
      r.gate.interrupted(signal);
      expect(r.gate.pending()?.interruptions).toBe(MAX_INTERRUPTED_READBACKS);
      r.scheduler.advanceBy(wait - 1);
      expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A, READBACK_A]);
      r.scheduler.advanceBy(1);
      expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A, READBACK_A, STOPPED_LINE]);

      r.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
      expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A, READBACK_A, STOPPED_LINE]);
      const pending = r.gate.pending();
      expect(pending?.id).toBe(opened.id);
      expect(pending?.state).toBe('reading');
      expect(pending?.utteranceId).toBeNull();
      expect(pending?.interruptions).toBe(MAX_INTERRUPTED_READBACKS);
      expect(r.consents).toEqual([]);
      expect(r.endings).toEqual([]);
    });

    it(`[T06] no ${signal} signal and no timer of the wait arms the gate: only the finish of the replay plus the guard does`, () => {
      const tracker = createScriptedPlaybackTracker();
      const r = rig(tracker);
      begin(r);
      const first = inFlight(r);
      tracker.finish(first);
      r.scheduler.advanceBy(GUARD_MS / 2);

      r.gate.interrupted(signal);
      expect(r.gate.pending()?.interruptions).toBe(1);
      expect(r.gate.pending()?.utteranceId).toBeNull();
      r.scheduler.advanceBy(GUARD_MS);
      expect(r.gate.pending()?.state).toBe('reading');
      expect(r.gate.key('1')).toBe('discarded');

      r.scheduler.advanceBy(wait - GUARD_MS);
      expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_A]);
      r.scheduler.advanceBy(GUARD_MS * 3);
      expect(r.gate.pending()?.state).toBe('reading');
      expect(r.gate.key('1')).toBe('discarded');

      tracker.finish(inFlight(r));
      r.scheduler.advanceBy(GUARD_MS - 1);
      expect(r.gate.pending()?.state).toBe('reading');
      r.scheduler.advanceBy(1);
      expect(r.gate.pending()?.state).toBe('armed');
      expect(r.gate.key('1')).toBe('consented');
      expect(r.consents).toHaveLength(1);
    });
  }

  it('[T06] an armed confirmation ignores every signal: it stays armed, nothing is counted or read again, and 1 consents', () => {
    const tracker = createScriptedPlaybackTracker();
    const r = rig(tracker);
    const opened = begin(r);
    tracker.finish(inFlight(r));
    r.scheduler.advanceBy(GUARD_MS);
    const armed = r.gate.pending();
    expect(armed?.state).toBe('armed');

    for (const [, report] of REPORTS) report(r.gate);
    expect(r.gate.pending()).toEqual(armed);

    r.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
    expect(r.gate.pending()).toEqual(armed);
    expect(spokenTexts(r)).toEqual([READBACK_A]);
    expect(r.gate.key('1')).toBe('consented');
    expect(r.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });

  it('[T06] begin during the hold wait ends the waiting confirmation as replaced, and its readback is never read again', () => {
    const r = rig(createScriptedPlaybackTracker());
    const first = begin(r);
    r.scheduler.advanceBy(500);
    r.gate.interrupted('speaking');
    const second = begin(r, READBACK_B);

    expect(r.endings.map((ending) => ending.reason)).toEqual(['replaced']);
    expect(r.endings[0]?.confirmation.id).toBe(first.id);
    r.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
    expect(spokenTexts(r)).toEqual([READBACK_A, READBACK_B]);
    expect(r.gate.pending()?.id).toBe(second.id);
    expect(r.gate.pending()?.interruptions).toBe(0);
  });
});
