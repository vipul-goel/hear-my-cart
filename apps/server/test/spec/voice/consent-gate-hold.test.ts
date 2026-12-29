import { describe, expect, it } from 'vitest';

import type {
  Confirmation,
  ScriptedPlaybackTracker,
  SpeechTurn,
  Turn,
} from '../../../src/voice/session/index.js';
import {
  GUARD_MS,
  HOLD_WAIT_MS,
  NOT_COUNTED_LINES,
  QUESTION,
  QUIET_MS,
  READBACK_A,
  READBACK_B,
  WITHDRAW_OFFER,
  arm,
  draftRequest,
  finishReadback,
  interruptCall,
  openConfirmation,
  openDraftA,
  openPausedKeypadRequest,
  pendingOf,
  press,
  scriptedHarness,
  settle,
  speak,
  utteranceOver,
  withdrawalRequest,
  type Harness,
} from './consent-harness.js';

/*
 * A 1 while the call is still working out what the caller has just said. Once a confirmation is
 * pending, a caller utterance the platform reports as complete (a final prompt) holds it until the
 * flow has worked out the words and says so (`understood`, with the turn the utterance came in).
 * While it is held a 1 sends nothing. The first 1 pressed in that wait is an answer that did not
 * count, as a yes is: the caller is told so and hears the readback again, and only a 1 pressed once
 * that new reading has been heard to its end, and the guard window has passed, sends. A key that has
 * the readback read again for another reason, or the end of the confirmation, also ends the wait; the
 * replay after an interruption does not. The caller may be taking the request back, so the gate fails
 * closed, at the cost of a second reading.
 */

type Scripted = Harness<ScriptedPlaybackTracker>;

/** The speech turn the flow was handed most recently; fails the test when there is none. */
function latestTurn(h: Scripted): SpeechTurn {
  const latest = h.flow.speechTurns.at(-1);
  expect(latest, 'the flow should have received a speech turn').toBeDefined();
  if (latest === undefined) throw new Error('The flow received no speech turn.');
  return latest;
}

/** A flow that works out every utterance at once: it calls understood with the turn it was handed. */
function understandAtOnce(h: Scripted): void {
  h.flow.onSpeech = (_text, session) => {
    session.gate.understood(latestTurn(h).turn);
  };
}

/** What is read back in these tests for each kind of question. */
const QUESTIONS = { draft: READBACK_A, withdrawal: WITHDRAW_OFFER } as const;

/**
 * Presses 1 and expects it to be held: nothing sent or ended, the caller told that it did not count,
 * and the same question read again, once, as a new reading that alone can arm the gate.
 */
function expectHeldOne(h: Scripted, opened: Confirmation): void {
  const { kind } = opened.subject;
  const before = pendingOf(h);
  const results = h.flow.gateKeys.length;
  const from = h.port.messages.length;
  press(h, '1');
  expect(h.flow.consents).toEqual([]);
  expect(h.flow.endings).toEqual([]);
  expect(h.flow.gateKeys.slice(results)).toEqual(['held']);
  expect(h.port.texts(from)).toEqual([NOT_COUNTED_LINES[kind], QUESTIONS[kind]]);
  const pending = pendingOf(h);
  expect(pending).toMatchObject({
    id: opened.id,
    state: 'reading',
    interruptions: before.interruptions,
    targetVersion: opened.targetVersion,
    expiresAt: opened.expiresAt,
  });
  expect(pending.utteranceId, 'a new reading').not.toBe(before.utteranceId);
}

/**
 * After a held 1: a 1 while the question is read again, one as it ends and one at the last instant of
 * the guard window send nothing and add no line. Then the gate is armed.
 */
function hearAgain(h: Scripted): void {
  const results = h.flow.gateKeys.length;
  const from = h.port.messages.length;
  press(h, '1');
  finishReadback(h);
  press(h, '1');
  h.scheduler.advanceBy(GUARD_MS - 1);
  press(h, '1');
  expect(h.flow.gateKeys.slice(results)).toEqual(['discarded', 'discarded', 'discarded']);
  expect(h.flow.consents).toEqual([]);
  expect(h.port.texts(from)).toEqual([]);
  h.scheduler.advanceBy(1);
  expect(pendingOf(h).state).toBe('armed');
}

/** Presses 1 and expects it to consent, once, to the given confirmation. */
function expectConsentingOne(h: Scripted, opened: Confirmation): void {
  const results = h.flow.gateKeys.length;
  press(h, '1');
  expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  expect(h.flow.gateKeys.slice(results)).toEqual(['consented']);
  expect(h.flow.endings).toEqual([]);
  expect(h.session.gate.pending()).toBeNull();
}

describe('[T06] consent gate: a 1 while the call is still working out what the caller just said', () => {
  it('[T06] after an armed readback a final utterance holds the confirmation: the first 1 sends nothing, is answered held and has the readback read again, and a 1 after that reading consents once', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    arm(h);
    const handed: (Confirmation | null)[] = [];
    h.flow.onGateKey = (_result, pending) => {
      handed.push(pending);
    };

    speak(h, 'wait, the filter one', true);
    expect(h.flow.speeches).toEqual(['wait, the filter one']);
    // Hearing the words ends, re-reads and arms nothing.
    expect(pendingOf(h).state).toBe('armed');
    expect(h.port.count(READBACK_A)).toBe(1);

    expectHeldOne(h, opened);
    expect(h.flow.keys).toEqual([]);
    // The flow is told, with the confirmation as it stands: still pending, and being read again.
    expect(handed).toHaveLength(1);
    expect(handed[0]?.id).toBe(opened.id);
    expect(handed[0]?.state).toBe('reading');

    hearAgain(h);
    expectConsentingOne(h, opened);
    expect(h.flow.gateKeys).toEqual(['held', 'discarded', 'discarded', 'discarded', 'consented']);
  });

  it('[T06] when the flow has worked out the words and calls understood with their turn, a 1 consents at once', () => {
    const h = scriptedHarness();
    understandAtOnce(h);
    const opened = openDraftA(h);
    arm(h);

    speak(h, QUESTION, true);
    expectConsentingOne(h, opened);
  });

  it('[T06] when the flow works the words out later, through the turn, the hold ends then and a 1 after it consents at once', () => {
    const h = scriptedHarness();
    // The answer for the words comes one second later, as a model reply would.
    h.flow.onSpeech = (_text, session) => {
      const kept = latestTurn(h);
      h.scheduler.schedule(1000, () => {
        kept.turn.act(() => {
          session.gate.understood(kept.turn);
        });
      });
    };
    const opened = openDraftA(h);
    arm(h);

    speak(h, QUESTION, true);
    h.scheduler.advanceBy(1000);
    expectConsentingOne(h, opened);
  });

  it('[T06] a 1 before the call has worked out the words sends nothing and ends the wait, so a fresh 1 after the new reading consents', () => {
    const h = scriptedHarness();
    h.flow.onSpeech = (_text, session) => {
      const kept = latestTurn(h);
      h.scheduler.schedule(1000, () => {
        kept.turn.act(() => {
          session.gate.understood(kept.turn);
        });
      });
    };
    const opened = openDraftA(h);
    arm(h);

    speak(h, 'wait, the filter one', true);
    h.scheduler.advanceBy(500);
    expectHeldOne(h, opened);
    // The key ended the turn, so the answer that would have come now cannot act.
    h.scheduler.advanceBy(500);
    expect(pendingOf(h).state).toBe('reading');
    arm(h);
    expectConsentingOne(h, opened);
    expect(h.flow.gateKeys).toEqual(['held', 'consented']);
  });

  for (const given of ['the older turn', 'the latest turn'] as const) {
    const outcome =
      given === 'the older turn'
        ? 'lifts nothing, so the first 1 is held'
        : 'lifts the hold, so the first 1 consents';
    it(`[T06] two utterances after an armed readback: understood with ${given} ${outcome}`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      arm(h);

      speak(h, 'the instant one', true);
      const older = latestTurn(h);
      speak(h, 'no, wait', true);
      const latest = latestTurn(h);
      expect(latest).not.toBe(older);
      expect(older.turn.isCurrent()).toBe(false);
      expect(latest.turn.isCurrent()).toBe(true);

      h.session.gate.understood(given === 'the older turn' ? older.turn : latest.turn);
      if (given === 'the older turn') {
        expectHeldOne(h, opened);
        hearAgain(h);
      }
      expectConsentingOne(h, opened);
    });
  }

  it('[T06] understood with a turn that a key ended lifts nothing: the first 1 after it is still held', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    arm(h);
    speak(h, QUESTION, true);
    const kept = latestTurn(h);

    // Armed, 4 is ignored, and as new caller input it ends the turn.
    press(h, '4');
    expect(h.flow.gateKeys).toEqual(['ignored']);
    expect(kept.turn.isCurrent()).toBe(false);
    h.session.gate.understood(kept.turn);

    expectHeldOne(h, opened);
    arm(h);
    expectConsentingOne(h, opened);
    expect(h.flow.gateKeys).toEqual(['ignored', 'held', 'consented']);
  });

  it('[T06] digits other than 1, 2 and 7 while held are ignored and leave the hold in place', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    arm(h);
    speak(h, QUESTION, true);
    const keys = ['0', '3', '4', '5', '6', '8', '9', '#'] as const;

    press(h, ...keys);
    expect(h.flow.gateKeys).toEqual(keys.map(() => 'ignored'));
    expect(h.flow.keys).toEqual([]);
    expectHeldOne(h, opened);
    hearAgain(h);
    expectConsentingOne(h, opened);
  });

  it('[T06] understood with a value that is not a turn does nothing and never throws, whether or not a confirmation is held', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    const notTurns: unknown[] = ['1', 1, null, undefined, {}, { isCurrent: () => true }];

    for (const value of notTurns) {
      expect(() => {
        h.session.gate.understood(value as Turn);
      }).not.toThrow();
    }
    arm(h);
    speak(h, QUESTION, true);
    const kept = latestTurn(h);
    for (const value of notTurns) {
      expect(() => {
        h.session.gate.understood(value as Turn);
      }).not.toThrow();
    }

    expectHeldOne(h, opened);
    arm(h);
    expectConsentingOne(h, opened);
    // Nothing is held or pending any more: understood with the turn that held it does nothing.
    expect(() => {
      h.session.gate.understood(kept.turn);
    }).not.toThrow();
    expect(h.session.gate.pending()).toBeNull();
    expect(h.flow.consents).toHaveLength(1);
  });

  it('[T06] the utterance that asks for the request does not hold its own readback: a fresh 1 after it consents at once', () => {
    const h = scriptedHarness();
    h.flow.onSpeech = (text, session) => {
      if (text === 'change the coffee to one') {
        session.gate.begin(draftRequest(h.scheduler, { readback: READBACK_A }));
      }
    };
    h.session.start();
    settle(h);

    speak(h, 'change the coffee to one', true);
    const opened = pendingOf(h);
    arm(h);
    expectConsentingOne(h, opened);
  });

  it('[T06] speech heard while nothing is pending does not hold a confirmation opened afterwards', () => {
    const h = scriptedHarness();
    h.flow.onKey = (key, session) => {
      if (key === '#') session.gate.begin(draftRequest(h.scheduler, { readback: READBACK_A }));
    };
    h.session.start();
    settle(h);

    speak(h, QUESTION, true);
    expect(h.session.gate.pending()).toBeNull();
    press(h, '#');
    const opened = pendingOf(h);
    arm(h);
    expectConsentingOne(h, opened);
  });

  it('[T06] words that are a new request replace the draft: the new confirmation starts with no hold and a fresh 1 after its readback consents at once', () => {
    const h = scriptedHarness();
    const newRequest = 'actually, remove the bread';
    h.flow.onSpeech = (text, session) => {
      if (text === newRequest) {
        session.gate.begin(draftRequest(h.scheduler, { readback: READBACK_B, draftId: 'draftB' }));
      }
    };
    const first = openDraftA(h);
    arm(h);

    speak(h, newRequest, true);
    expect(h.flow.reasons()).toEqual(['replaced']);
    expect(h.flow.endings[0]?.confirmation.id).toBe(first.id);
    const second = pendingOf(h);
    expect(second.id).not.toBe(first.id);
    expect(second.subject).toEqual({ kind: 'draft', draftId: 'draftB' });
    expect(h.port.count(READBACK_B)).toBe(1);

    arm(h);
    const results = h.flow.gateKeys.length;
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([second.id]);
    expect(h.flow.gateKeys.slice(results)).toEqual(['consented']);
    expect(h.flow.reasons()).toEqual(['replaced']);
  });
});

describe('[T06] consent gate: the hold and a readback that caller speech cut into', () => {
  it('[T06] an utterance over the readback keeps the hold through the replay: the first fresh 1 after the replay sends nothing and has it read once more, and a 1 after that reading consents once', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    h.scheduler.advanceBy(500);

    utteranceOver(h);
    expect(pendingOf(h).interruptions).toBe(1);
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.port.count(READBACK_A)).toBe(2);
    arm(h);

    expectHeldOne(h, opened);
    arm(h);
    expectConsentingOne(h, opened);
    expect(h.flow.gateKeys).toEqual(['held', 'consented']);
  });

  it('[T06] an utterance over the readback that the flow has worked out holds nothing: the first fresh 1 after the replay consents', () => {
    const h = scriptedHarness();
    understandAtOnce(h);
    const opened = openDraftA(h);
    h.scheduler.advanceBy(500);

    utteranceOver(h);
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.port.count(READBACK_A)).toBe(2);
    arm(h);

    expectConsentingOne(h, opened);
  });

  it('[T06] a 1 in the wait for the replay sends nothing and ends the hold, so the first fresh 1 after the replay consents', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    h.scheduler.advanceBy(500);

    utteranceOver(h);
    h.scheduler.advanceBy(100);
    press(h, '1');
    expect(h.flow.gateKeys).toEqual(['discarded']);
    expect(h.flow.consents).toEqual([]);

    h.scheduler.advanceBy(QUIET_MS);
    expect(h.port.count(READBACK_A)).toBe(2);
    arm(h);
    expectConsentingOne(h, opened);
    expect(h.flow.gateKeys).toEqual(['discarded', 'consented']);
  });
});

/** Caller input that does not report a complete utterance. */
const NOT_COMPLETE: readonly (readonly [string, (h: Scripted) => void])[] = [
  [
    'a partial prompt',
    (h) => {
      speak(h, 'wait', false);
    },
  ],
  [
    'an interrupt message',
    (h) => {
      interruptCall(h);
    },
  ],
  [
    'an interrupt message and then partial prompts',
    (h) => {
      interruptCall(h);
      speak(h, 'wait', false);
      speak(h, 'wait, the', false);
    },
  ],
];

describe('[T06] consent gate: input that holds nothing', () => {
  for (const [name, input] of NOT_COMPLETE) {
    it(`[T06] ${name} after an armed readback holds nothing, because the call does not have the words yet: a 1 consents at once`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      arm(h);

      input(h);
      expect(pendingOf(h).state).toBe('armed');
      expectConsentingOne(h, opened);
    });
  }

  it('[T06] an interrupt message and partial prompts over the readback hold nothing: after the replay a fresh 1 consents at once', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    h.scheduler.advanceBy(500);

    interruptCall(h);
    speak(h, 'wait', false);
    expect(pendingOf(h).interruptions).toBe(1);
    h.scheduler.advanceBy(HOLD_WAIT_MS);
    expect(h.port.count(READBACK_A)).toBe(2);
    arm(h);

    expectConsentingOne(h, opened);
  });

  it('[T06] speech while paused holds nothing: a final utterance after the readback is dropped and a fresh 1 consents at once', () => {
    const h = openPausedKeypadRequest();
    const opened = pendingOf(h);
    arm(h);

    speak(h, 'wait, the filter one', true);
    expect(h.flow.speeches).toEqual([]);
    expect(pendingOf(h).state).toBe('armed');
    expectConsentingOne(h, opened);
  });
});

describe('[T06] consent gate: 7 and 2 while held', () => {
  it('[T06] 7 while held reads the readback again and ends the hold: a fresh 1 after the repeat consents once', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    arm(h);
    speak(h, QUESTION, true);

    press(h, '7');
    expect(h.flow.gateKeys).toEqual(['repeating']);
    expect(h.port.count(READBACK_A)).toBe(2);
    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.state).toBe('reading');

    finishReadback(h);
    h.scheduler.advanceBy(GUARD_MS);
    expectConsentingOne(h, opened);
    expect(h.flow.gateKeys).toEqual(['repeating', 'consented']);
  });

  it('[T06] 2 while held cancels the draft: nothing is sent, and a later 1 sends nothing', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    arm(h);
    speak(h, QUESTION, true);

    press(h, '2');
    expect(h.flow.reasons()).toEqual(['cancelled']);
    expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
    expect(h.flow.gateKeys).toEqual(['cancelled']);
    expect(h.session.gate.pending()).toBeNull();

    press(h, '1');
    h.scheduler.advanceBy(GUARD_MS);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toHaveLength(1);
    // With nothing pending, a 1 is an ordinary key for the flow.
    expect(h.flow.keys).toEqual(['1', '1']);
  });
});

describe('[T06] consent gate: a withdraw offer is held the same way', () => {
  it('[T06] after an armed withdraw offer a final utterance holds it: the first 1 withdraws nothing and has the offer read again, and a 1 after that reading withdraws once', () => {
    const h = scriptedHarness();
    const opened = openConfirmation(h, (clock) =>
      withdrawalRequest(clock, { readback: WITHDRAW_OFFER }),
    );
    arm(h);

    speak(h, 'hold on', true);
    expectHeldOne(h, opened);
    hearAgain(h);
    expectConsentingOne(h, opened);
    expect(h.flow.consents[0]?.subject).toEqual({ kind: 'withdrawal', requestId: 'requestA' });
  });

  it('[T06] after an armed withdraw offer, words the flow has worked out hold nothing: a 1 withdraws at once', () => {
    const h = scriptedHarness();
    understandAtOnce(h);
    const opened = openConfirmation(h, (clock) =>
      withdrawalRequest(clock, { readback: WITHDRAW_OFFER }),
    );
    arm(h);

    speak(h, 'hold on', true);
    expectConsentingOne(h, opened);
    expect(h.flow.consents[0]?.subject).toEqual({ kind: 'withdrawal', requestId: 'requestA' });
  });
});
