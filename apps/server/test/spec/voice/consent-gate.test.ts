import { describe, expect, it } from 'vitest';

import {
  MAX_INTERRUPTED_READBACKS,
  type Confirmation,
  type ScriptedPlaybackTracker,
} from '../../../src/voice/session/index.js';
import type { CallEndSource, DtmfKey } from '../../../src/voice/twilio/types.js';
import {
  DRAFT_LIFETIME_MS,
  GUARD_MS,
  HOLD_WAIT_MS,
  INTERRUPT_MESSAGE,
  QUIET_MS,
  READBACK_A,
  READBACK_B,
  START_MS,
  STOPPED_LINE,
  UNCERTAIN_LINE,
  UTTERANCE_MS,
  WITHDRAW_OFFER,
  arm,
  draftRequest,
  finishReadback,
  interruptCall,
  interruptReadbacksAlone,
  openConfirmation,
  openDraftA,
  pauseOnStar,
  pendingOf,
  press,
  promptMessage,
  readbackInFlight,
  scriptedHarness,
  settle,
  speak,
  speakOverReadbacks,
  target,
  withdrawalRequest,
  type Harness,
} from './consent-harness.js';

type Scripted = Harness<ScriptedPlaybackTracker>;

/** Keys that have no meaning while a confirmation is pending. */
const NON_CONSENT_KEYS: readonly DtmfKey[] = ['0', '3', '4', '5', '6', '8', '9', '#'];

/** Spoken phrases that sound like an instruction to send, cancel, withdraw or approve. */
const ACTION_PHRASES = [
  'yes',
  'yes, send it',
  'send',
  'send the request',
  'confirm',
  'cancel',
  'cancel it',
  'withdraw',
  'withdraw the request',
  'approve',
  'approve it',
  'press one',
] as const;

describe('[T06] consent gate: spoken words are never consent', () => {
  it('[T06] spoken yes, send, cancel, withdraw and approve after an armed readback send nothing and end nothing', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    arm(h);

    for (const phrase of ACTION_PHRASES) {
      speak(h, phrase, false);
      speak(h, phrase, true);
    }
    h.scheduler.advanceBy(QUIET_MS * 2);

    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toEqual([]);
    expect(h.flow.speeches).toEqual([...ACTION_PHRASES]);
    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.state).toBe('armed');
    expect(h.port.count(READBACK_A)).toBe(1);

    // The flow never worked out those words, so the first 1 is held: it sends nothing, and the
    // readback is read again. Only a 1 after that reading counts.
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.gateKeys).toEqual(['held']);
    expect(h.flow.endings).toEqual([]);
    expect(pendingOf(h).state).toBe('reading');
    expect(h.port.count(READBACK_A)).toBe(2);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    arm(h);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });

  it('[T06] a spoken yes during the readback is an interruption, never consent', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    h.scheduler.advanceBy(400);

    speak(h, 'yes', false);
    speak(h, 'yes, send it', true);

    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toEqual([]);
    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.state).toBe('reading');
    expect(pending.utteranceId).toBeNull();
  });

  it('[T06] spoken phrases during the guard window send nothing and the gate never arms on them', () => {
    const h = scriptedHarness();
    openDraftA(h);
    finishReadback(h);
    h.scheduler.advanceBy(100);

    speak(h, 'yes', true);
    h.scheduler.advanceBy(GUARD_MS);

    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toEqual([]);
    expect(pendingOf(h).state).toBe('reading');
  });
});

describe('[T06] consent gate: an early 1', () => {
  it('[T06] a 1 while the readback plays is discarded and never counts later; a fresh 1 then consents once', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    h.scheduler.advanceBy(500);

    press(h, '1');
    expect(h.flow.keys).toEqual([]);
    expect(h.flow.consents).toEqual([]);
    // A scripted tracker answers not-finished, not unknown: there is no re-prompt.
    expect(h.port.count(UNCERTAIN_LINE)).toBe(0);
    expect(h.port.count(READBACK_A)).toBe(1);

    arm(h);
    h.scheduler.advanceBy(1000);
    expect(h.flow.consents).toEqual([]);
    expect(pendingOf(h).id).toBe(opened.id);

    press(h, '1');
    expect(h.flow.consents).toHaveLength(1);
    expect(h.flow.consents[0]?.id).toBe(opened.id);
    expect(h.flow.endings).toEqual([]);
    expect(h.session.gate.pending()).toBeNull();
  });
});

describe('[T06] consent gate: the guard window', () => {
  it('[T06] a 1 one millisecond before the guard ends sends nothing; a 1 at the guard consents', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    h.scheduler.advanceBy(4000);
    finishReadback(h);

    h.scheduler.advanceBy(GUARD_MS - 1);
    expect(pendingOf(h).state).toBe('reading');
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.keys).toEqual([]);

    h.scheduler.advanceBy(1);
    expect(pendingOf(h).state).toBe('armed');
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });

  it('[T06] a 1 at the moment the readback finishes is discarded', () => {
    const h = scriptedHarness();
    openDraftA(h);
    finishReadback(h);

    press(h, '1');
    h.scheduler.advanceBy(GUARD_MS);
    expect(h.flow.consents).toEqual([]);
    expect(pendingOf(h).state).toBe('armed');
  });

  it('[T06] the guard runs from the finish, not from the moment the readback was sent', () => {
    const h = scriptedHarness();
    openDraftA(h);
    h.scheduler.advanceBy(10_000);
    finishReadback(h);

    h.scheduler.advanceBy(GUARD_MS - 1);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(pendingOf(h).state).toBe('reading');
  });
});

describe('[T06] consent gate: buffered digits', () => {
  it('[T06] keys other than 2 delivered after the readback finished but before the gate armed are all discarded', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    h.scheduler.advanceBy(3000);
    finishReadback(h);
    const before = h.port.messages.length;

    // Pressed during the readback and delivered in a burst at and just after its end.
    press(h, '1', '1', '7', '3', '#');
    h.scheduler.advanceBy(40);
    press(h, '1', '7', '1');

    expect(h.flow.keys).toEqual([]);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toEqual([]);
    expect(h.port.texts(before)).toEqual([]);

    h.scheduler.advanceBy(GUARD_MS);
    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.state).toBe('armed');
    expect(h.flow.consents).toEqual([]);
    expect(h.port.count(READBACK_A)).toBe(1);

    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });

  it('[T06] a 2 in a buffered burst delivered before the gate armed cancels the draft: nothing is said, and the keys after it and a later 1 send nothing', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    h.scheduler.advanceBy(3000);
    finishReadback(h);
    const before = h.port.messages.length;

    // Pressed during the readback and delivered in a burst at its end, the 2 among them.
    press(h, '1', '1', '2', '7', '3', '#');

    expect(h.flow.reasons()).toEqual(['cancelled']);
    expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
    expect(h.flow.gateKeys).toEqual(['discarded', 'discarded', 'cancelled']);
    expect(h.session.gate.pending()).toBeNull();
    // With nothing pending, the keys after the 2 are ordinary keys for the flow.
    expect(h.flow.keys).toEqual(['7', '3', '#']);

    // The guard passing arms nothing, and a later 1 sends nothing.
    h.scheduler.advanceBy(GUARD_MS);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toHaveLength(1);
    expect(h.port.texts(before)).toEqual([]);
  });
});

describe('[T06] consent gate: sending the readback never arms on its own', () => {
  it('[T06] with no finish reported, a 1 after a long wait sends nothing', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    const readback = readbackInFlight(h);
    expect(h.tracker.lastSent()?.text).toBe(READBACK_A);

    for (let step = 0; step < 44; step += 1) h.scheduler.advanceBy(1000);
    expect(h.tracker.answer(readback)).toBe('not-finished');
    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.state).toBe('reading');
    expect(pending.utteranceId).toBe(readback);

    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.keys).toEqual([]);
    expect(pendingOf(h).state).toBe('reading');
  });

  it('[T06] other utterances finishing never arm the confirmation', () => {
    const h = scriptedHarness();
    const before = 'Test line: said before the readback.';
    const after = 'Test line: said after the readback.';
    h.flow.onStarted = (session) => {
      session.speech.say({ priority: 'answer', render: () => before });
      session.gate.begin(draftRequest(h.scheduler, { readback: READBACK_A }));
      session.speech.say({ priority: 'answer', render: () => after });
    };
    h.session.start();
    settle(h);
    const opened = pendingOf(h);
    const others = h.tracker.sent().filter((sent) => sent.text === before || sent.text === after);
    expect(others).toHaveLength(2);

    for (const other of others) {
      expect(other.id).not.toBe(opened.utteranceId);
      h.tracker.finish(other.id);
    }
    h.scheduler.advanceBy(GUARD_MS * 10);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(pendingOf(h).state).toBe('reading');

    finishReadback(h);
    h.scheduler.advanceBy(GUARD_MS);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });
});

type Signal = (h: Scripted) => void;

/**
 * Caller input that cuts into the readback, and how long after the last of it the readback is read
 * again: the quiet window after a final prompt, the hold wait after a sign that the caller is
 * still speaking.
 */
const INTERRUPTIONS: readonly (readonly [string, Signal, number])[] = [
  ['an interrupt message', (h) => h.session.onMessage(INTERRUPT_MESSAGE), HOLD_WAIT_MS],
  ['a partial prompt', (h) => h.session.onMessage(promptMessage('wait', false)), HOLD_WAIT_MS],
  [
    'a final prompt',
    (h) => h.session.onMessage(promptMessage('what is the total', true)),
    QUIET_MS,
  ],
  [
    'the tracker reporting the readback cut off',
    (h) => h.tracker.interrupt(readbackInFlight(h)),
    HOLD_WAIT_MS,
  ],
  [
    'an interrupt message and then the final prompt of the same utterance',
    (h) => {
      h.session.onMessage(INTERRUPT_MESSAGE);
      settle(h);
      h.scheduler.advanceBy(UTTERANCE_MS);
      h.session.onMessage(promptMessage('what is the total', true));
    },
    QUIET_MS,
  ],
  [
    'a final prompt and then an interrupt message',
    (h) => {
      h.session.onMessage(promptMessage('what is the total', true));
      settle(h);
      h.scheduler.advanceBy(200);
      h.session.onMessage(INTERRUPT_MESSAGE);
    },
    HOLD_WAIT_MS,
  ],
];

describe('[T06] consent gate: interruption of the readback', () => {
  it('[T06] a partial prompt inside the guard window and a real interrupt after it, still inside: the readback is read again, and only a fresh 1 after that consents', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    h.scheduler.advanceBy(2000);
    finishReadback(h);
    h.scheduler.advanceBy(GUARD_MS / 2);
    speak(h, 'wait', false);
    h.scheduler.advanceBy(GUARD_MS / 2 - 1);
    interruptCall(h);
    expect(pendingOf(h).interruptions).toBe(1);
    expect(pendingOf(h).utteranceId).toBeNull();
    h.scheduler.advanceBy(GUARD_MS);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    h.scheduler.advanceBy(HOLD_WAIT_MS - GUARD_MS);
    expect(h.port.count(READBACK_A)).toBe(2);
    finishReadback(h);
    h.scheduler.advanceBy(GUARD_MS);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });

  for (const phase of ['while it plays', 'inside the guard window'] as const) {
    for (const [name, signal, wait] of INTERRUPTIONS) {
      it(`[T06] ${name} ${phase}: the draft stays, the readback is replayed, and only a fresh 1 after the replay consents`, () => {
        const h = scriptedHarness();
        const opened = openDraftA(h);
        const first = readbackInFlight(h);
        if (phase === 'inside the guard window') {
          h.scheduler.advanceBy(2000);
          h.tracker.finish(first);
          h.scheduler.advanceBy(GUARD_MS / 2);
        } else {
          h.scheduler.advanceBy(500);
        }

        signal(h);
        settle(h);

        let pending = pendingOf(h);
        expect(pending.id).toBe(opened.id);
        expect(pending.subject).toEqual(opened.subject);
        expect(pending.state).toBe('reading');
        expect(pending.utteranceId).toBeNull();
        expect(pending.interruptions).toBe(1);
        expect(h.flow.endings).toEqual([]);

        // A 1 during the wait sends nothing.
        h.scheduler.advanceBy(100);
        press(h, '1');
        // The interrupted readback finishing late does not arm the gate.
        if (phase === 'while it plays') h.tracker.finish(first);
        h.scheduler.advanceBy(GUARD_MS);
        press(h, '1');
        expect(h.flow.consents).toEqual([]);
        expect(h.flow.keys).toEqual([]);
        expect(pendingOf(h).state).toBe('reading');
        expect(h.port.count(READBACK_A)).toBe(1);

        // The replay comes once the wait the last caller input called for has passed, and the
        // keys pressed during it did not move it.
        h.scheduler.advanceBy(wait - 100 - GUARD_MS - 1);
        expect(h.port.count(READBACK_A)).toBe(1);
        h.scheduler.advanceBy(1);
        expect(h.port.count(READBACK_A)).toBe(2);
        pending = pendingOf(h);
        expect(pending.id).toBe(opened.id);
        expect(pending.utteranceId).not.toBeNull();
        expect(pending.utteranceId).not.toBe(first);
        expect(pending.interruptions).toBe(1);

        // A 1 while the replay plays is discarded; consent only after the replay plus the guard.
        press(h, '1');
        h.scheduler.advanceBy(1200);
        finishReadback(h);
        h.scheduler.advanceBy(GUARD_MS - 1);
        press(h, '1');
        expect(h.flow.consents).toEqual([]);
        h.scheduler.advanceBy(1);
        press(h, '1');
        expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
        expect(h.flow.endings).toEqual([]);
        expect(h.flow.keys).toEqual([]);
      });
    }
  }

  it('[T06] an interruption while armed changes nothing: no replay, and 1 still consents', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    arm(h);

    interruptCall(h);
    speak(h, 'hmm', false);
    h.scheduler.advanceBy(QUIET_MS * 2);

    const pending = pendingOf(h);
    expect(pending.state).toBe('armed');
    expect(pending.interruptions).toBe(0);
    expect(h.port.count(READBACK_A)).toBe(1);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });
});

describe('[T06] consent gate: one caller utterance is one interruption', () => {
  it('[T06] an interrupt, partial prompts and a final prompt closer together than the quiet window count once', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    const first = readbackInFlight(h);
    h.scheduler.advanceBy(300);

    interruptCall(h);
    h.tracker.interrupt(first);
    settle(h);
    h.scheduler.advanceBy(200);
    speak(h, 'what', false);
    h.scheduler.advanceBy(500);
    speak(h, 'what is the', false);
    h.scheduler.advanceBy(500);
    speak(h, 'what is the total', true);

    expect(pendingOf(h).interruptions).toBe(1);
    expect(h.port.count(READBACK_A)).toBe(1);

    // The wait restarted with the last part of the utterance.
    h.scheduler.advanceBy(QUIET_MS - 1);
    expect(h.port.count(READBACK_A)).toBe(1);
    h.scheduler.advanceBy(1);
    expect(h.port.count(READBACK_A)).toBe(2);

    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.interruptions).toBe(1);
    expect(pending.utteranceId).not.toBeNull();
    expect(h.port.count(STOPPED_LINE)).toBe(0);
    expect(h.flow.endings).toEqual([]);
  });
});

describe('[T06] consent gate: speech that is a new request replaces the draft', () => {
  const NEW_REQUEST = 'actually, remove the bread';

  function replaceOnSpeech(h: Scripted): void {
    h.flow.onSpeech = (text, session) => {
      if (text === NEW_REQUEST) {
        session.gate.begin(draftRequest(h.scheduler, { readback: READBACK_B, draftId: 'draftB' }));
      }
    };
  }

  it('[T06] during the readback: the old draft ends as replaced, the new one is read back, and only a fresh 1 after it consents', () => {
    const h = scriptedHarness();
    replaceOnSpeech(h);
    const first = openDraftA(h);
    h.scheduler.advanceBy(600);

    speak(h, NEW_REQUEST, true);

    expect(h.flow.reasons()).toEqual(['replaced']);
    expect(h.flow.endings[0]?.confirmation.id).toBe(first.id);
    const second = pendingOf(h);
    expect(second.id).not.toBe(first.id);
    expect(second.subject).toEqual({ kind: 'draft', draftId: 'draftB' });
    expect(second.state).toBe('reading');
    expect(second.interruptions).toBe(0);
    expect(second.utteranceId).not.toBeNull();
    expect(h.port.count(READBACK_B)).toBe(1);

    press(h, '1');
    expect(h.flow.consents).toEqual([]);

    // The replaced draft is not replayed, and the new readback is not replayed either.
    h.scheduler.advanceBy(QUIET_MS + 100);
    expect(h.port.count(READBACK_A)).toBe(1);
    expect(h.port.count(READBACK_B)).toBe(1);

    finishReadback(h);
    h.scheduler.advanceBy(GUARD_MS);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([second.id]);
    expect(h.flow.consents[0]?.subject).toEqual({ kind: 'draft', draftId: 'draftB' });
    expect(h.flow.reasons()).toEqual(['replaced']);
  });

  it('[T06] after the gate armed: the armed draft is replaced and a 1 right after sends neither draft', () => {
    const h = scriptedHarness();
    replaceOnSpeech(h);
    const first = openDraftA(h);
    arm(h);

    speak(h, NEW_REQUEST, true);
    expect(h.flow.reasons()).toEqual(['replaced']);
    expect(h.flow.endings[0]?.confirmation.id).toBe(first.id);

    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    const second = pendingOf(h);
    expect(second.id).not.toBe(first.id);
    expect(second.state).toBe('reading');

    finishReadback(h);
    h.scheduler.advanceBy(GUARD_MS);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([second.id]);
  });
});

describe('[T06] consent gate: three interrupted readbacks stop the replays', () => {
  function stopped(): { h: Scripted; openedId: string } {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    speakOverReadbacks(h, 3);
    return { h, openedId: opened.id };
  }

  it('[T06] the replay limit is three interrupted readbacks', () => {
    expect(MAX_INTERRUPTED_READBACKS).toBe(3);
  });

  it('[T06] after the third interruption the stopped line is said once, no readback follows, and nothing was sent', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);

    speakOverReadbacks(h, 1);
    expect(h.port.count(READBACK_A)).toBe(2);
    speakOverReadbacks(h, 1);
    expect(h.port.count(READBACK_A)).toBe(3);
    expect(h.port.count(STOPPED_LINE)).toBe(0);
    speakOverReadbacks(h, 1);

    expect(h.port.count(READBACK_A)).toBe(3);
    expect(h.port.count(STOPPED_LINE)).toBe(1);
    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.state).toBe('reading');
    expect(pending.utteranceId).toBeNull();
    expect(pending.interruptions).toBe(3);

    h.scheduler.advanceBy(10_000);
    expect(h.port.count(READBACK_A)).toBe(3);
    expect(h.port.count(STOPPED_LINE)).toBe(1);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toEqual([]);
  });

  it('[T06] after the replays stopped, 7 reads the request again and a fresh 1 after it finishes consents once', () => {
    const { h, openedId } = stopped();

    press(h, '7');
    expect(h.flow.keys).toEqual([]);
    expect(h.port.count(READBACK_A)).toBe(4);
    const replay = readbackInFlight(h);
    expect(pendingOf(h).state).toBe('reading');

    press(h, '1');
    expect(h.flow.consents).toEqual([]);

    h.scheduler.advanceBy(2000);
    h.tracker.finish(replay);
    h.scheduler.advanceBy(GUARD_MS);
    expect(pendingOf(h).state).toBe('armed');
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([openedId]);
    expect(h.flow.endings).toEqual([]);
  });

  it('[T06] after the replays stopped, 2 cancels the draft', () => {
    const { h, openedId } = stopped();

    press(h, '2');
    expect(h.flow.reasons()).toEqual(['cancelled']);
    expect(h.flow.endings[0]?.confirmation.id).toBe(openedId);
    expect(h.session.gate.pending()).toBeNull();
    expect(h.flow.keys).toEqual([]);

    press(h, '1');
    expect(h.flow.consents).toEqual([]);
  });

  it('[T06] after the replays stopped, 1 sends nothing and the draft stays', () => {
    const { h, openedId } = stopped();

    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.keys).toEqual([]);
    expect(pendingOf(h).id).toBe(openedId);
    expect(h.port.count(READBACK_A)).toBe(3);
  });

  it('[T06] after the replays stopped, # reaches the flow for the keypad menu', () => {
    const { h, openedId } = stopped();

    press(h, '#');
    expect(h.flow.keys).toEqual(['#']);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toEqual([]);
    expect(pendingOf(h).id).toBe(openedId);
  });

  it('[T06] after the replays stopped, digits other than 1, 2 and 7 do nothing and reach no hotkey; 7 still reads the request again', () => {
    const { h, openedId } = stopped();
    const before = h.port.messages.length;

    press(h, ...NON_CONSENT_KEYS.filter((key) => key !== '#'));

    expect(h.flow.keys).toEqual([]);
    expect(h.port.texts(before)).toEqual([]);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toEqual([]);
    const pending = pendingOf(h);
    expect(pending.id).toBe(openedId);
    expect(pending.state).toBe('reading');
    expect(pending.utteranceId).toBeNull();

    press(h, '7');
    expect(h.flow.keys).toEqual([]);
    expect(h.port.texts(before)).toEqual([READBACK_A]);
    expect(pendingOf(h).utteranceId).not.toBeNull();
  });

  it('[T06] an interruption of the readback asked for with 7 counts again and stops the replays again', () => {
    const { h } = stopped();

    press(h, '7');
    expect(h.port.count(READBACK_A)).toBe(4);
    h.scheduler.advanceBy(100);
    interruptCall(h);
    expect(pendingOf(h).interruptions).toBe(4);
    // No final prompt follows: the stopped line comes when the hold wait runs out.
    h.scheduler.advanceBy(HOLD_WAIT_MS - 1);
    expect(h.port.count(STOPPED_LINE)).toBe(1);
    h.scheduler.advanceBy(1);

    expect(h.port.count(READBACK_A)).toBe(4);
    expect(h.port.count(STOPPED_LINE)).toBe(2);
    expect(pendingOf(h).utteranceId).toBeNull();
    expect(h.flow.consents).toEqual([]);
  });
});

describe('[T06] consent gate: expiry after 45 seconds', () => {
  it('[T06] one millisecond before expiry an armed 1 consents', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    expect(opened.expiresAt).toBe(START_MS + DRAFT_LIFETIME_MS);
    h.scheduler.advanceBy(1000);
    arm(h);

    h.scheduler.advanceTo(opened.expiresAt - 1);
    expect(h.flow.endings).toEqual([]);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });

  it('[T06] at 45 seconds the draft has ended as expired and a later 1 sends nothing', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    h.scheduler.advanceBy(1000);
    arm(h);

    h.scheduler.advanceTo(opened.expiresAt);
    expect(h.flow.reasons()).toEqual(['expired']);
    expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
    expect(h.session.gate.pending()).toBeNull();

    press(h, '1');
    h.scheduler.advanceBy(GUARD_MS);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
  });

  for (const phase of ['still reading', 'waiting after an interruption', 'stopped'] as const) {
    it(`[T06] a draft expires at 45 seconds when ${phase}`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      if (phase === 'waiting after an interruption') {
        h.scheduler.advanceTo(opened.expiresAt - 500);
        interruptCall(h);
      } else if (phase === 'stopped') {
        speakOverReadbacks(h, 3);
      }

      h.scheduler.advanceTo(opened.expiresAt - 1);
      expect(h.flow.endings).toEqual([]);
      h.scheduler.advanceTo(opened.expiresAt);
      expect(h.flow.reasons()).toEqual(['expired']);
      expect(h.session.gate.pending()).toBeNull();

      const readbacks = h.port.count(READBACK_A);
      h.scheduler.advanceBy(QUIET_MS * 2);
      expect(h.port.count(READBACK_A)).toBe(readbacks);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
    });
  }

  it('[T06] after expiry a new confirmation for the same draft gets a fresh readback and can be consented', () => {
    const h = scriptedHarness();
    h.flow.onSpeech = (text, session) => {
      if (text === 'read it again') {
        session.gate.begin(draftRequest(h.scheduler, { readback: READBACK_A }));
      }
    };
    const opened = openDraftA(h);
    h.scheduler.advanceTo(opened.expiresAt);
    expect(h.flow.reasons()).toEqual(['expired']);

    speak(h, 'read it again', true);
    const again = pendingOf(h);
    expect(again.id).not.toBe(opened.id);
    expect(again.subject).toEqual(opened.subject);
    expect(again.state).toBe('reading');
    expect(again.expiresAt).toBe(opened.expiresAt + DRAFT_LIFETIME_MS);
    expect(h.port.count(READBACK_A)).toBe(2);

    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    arm(h);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([again.id]);
  });
});

describe('[T06] consent gate: cancel with 2', () => {
  it('[T06] 2 after the readback ends the draft as cancelled and a later 1 sends nothing', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    arm(h);

    press(h, '2');
    expect(h.flow.reasons()).toEqual(['cancelled']);
    expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
    expect(h.session.gate.pending()).toBeNull();
    expect(h.flow.keys).toEqual([]);

    press(h, '1');
    h.scheduler.advanceBy(GUARD_MS);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toHaveLength(1);
  });

  for (const phase of [
    'while the readback plays',
    'inside the guard window',
    'in the wait after an interruption',
  ] as const) {
    it(`[T06] 2 ${phase}, before the gate armed, ends the draft as cancelled at once: nothing is said or read again, and a later 1 sends nothing`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      const first = readbackInFlight(h);
      if (phase === 'inside the guard window') {
        finishReadback(h);
        h.scheduler.advanceBy(GUARD_MS / 2);
      } else {
        h.scheduler.advanceBy(500);
        if (phase === 'in the wait after an interruption') interruptCall(h);
      }
      expect(pendingOf(h).state).toBe('reading');
      const before = h.port.messages.length;

      press(h, '2');
      expect(h.flow.reasons()).toEqual(['cancelled']);
      expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
      expect(h.flow.gateKeys).toEqual(['cancelled']);
      expect(h.flow.keys).toEqual([]);
      expect(h.session.gate.pending()).toBeNull();

      // Nothing comes back: the readback finishing, the guard and the wait arm and read nothing.
      if (phase === 'while the readback plays') h.tracker.finish(first);
      h.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
      expect(h.port.texts(before)).toEqual([]);
      press(h, '1');
      h.scheduler.advanceBy(GUARD_MS);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
      expect(h.flow.endings).toHaveLength(1);
    });
  }
});

describe('[T06] consent gate: repeat with 7', () => {
  it('[T06] 7 after the readback reads it again; a 1 while it plays is discarded; a fresh 1 after it finishes plus the guard consents once', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    const first = readbackInFlight(h);
    arm(h);

    press(h, '7');
    expect(h.flow.keys).toEqual([]);
    expect(h.port.count(READBACK_A)).toBe(2);
    let pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.state).toBe('reading');
    expect(pending.utteranceId).not.toBeNull();
    expect(pending.utteranceId).not.toBe(first);
    expect(pending.interruptions).toBe(0);

    press(h, '1');
    expect(h.flow.consents).toEqual([]);

    // Time alone does not arm the repeat.
    h.scheduler.advanceBy(10_000);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    pending = pendingOf(h);
    expect(pending.state).toBe('reading');

    finishReadback(h);
    h.scheduler.advanceBy(GUARD_MS - 1);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    h.scheduler.advanceBy(1);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
    expect(h.flow.endings).toEqual([]);
  });
});

describe('[T06] consent gate: a double confirm', () => {
  it('[T06] a second 1 right after a valid consent sends nothing more', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    arm(h);

    press(h, '1', '1');
    h.scheduler.advanceBy(1000);
    press(h, '1');

    expect(h.flow.consents).toHaveLength(1);
    expect(h.flow.consents[0]?.id).toBe(opened.id);
    expect(h.flow.endings).toEqual([]);
    expect(h.session.gate.pending()).toBeNull();
  });
});

describe('[T06] consent gate: a stale target version', () => {
  it('[T06] an armed 1 after the target version changed sends nothing and ends the confirmation as targetChanged', () => {
    const h = scriptedHarness();
    const line = target();
    const opened = openDraftA(h, line);
    arm(h);

    line.version = 5;
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.reasons()).toEqual(['targetChanged']);
    expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
    expect(h.session.gate.pending()).toBeNull();

    press(h, '1');
    expect(h.flow.consents).toEqual([]);
  });

  it('[T06] an armed 1 after the target disappeared sends nothing and ends the confirmation as targetChanged', () => {
    const h = scriptedHarness();
    const line = target();
    openDraftA(h, line);
    arm(h);

    line.version = null;
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.reasons()).toEqual(['targetChanged']);
    expect(h.session.gate.pending()).toBeNull();
  });

  it('[T06] a register change that leaves the target version the same still consents', () => {
    const h = scriptedHarness();
    const basket = { coffee: 4, tea: 2 };
    const opened = openConfirmation(h, (clock) => ({
      ...draftRequest(clock, { readback: READBACK_A }),
      currentTargetVersion: () => basket.coffee,
    }));
    arm(h);

    basket.tea = 3;
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
    expect(h.flow.endings).toEqual([]);
  });
});

describe('[T06] consent gate: other keys while a confirmation is pending', () => {
  it('[T06] digits other than 1, 2 and 7, and #, do nothing and reach no hotkey, before and after arming', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);
    const sentBefore = h.port.messages.length;

    // While the readback plays.
    press(h, ...NON_CONSENT_KEYS);
    // Inside the guard window.
    finishReadback(h);
    h.scheduler.advanceBy(50);
    press(h, ...NON_CONSENT_KEYS);
    expect(pendingOf(h).state).toBe('reading');
    // Once armed.
    h.scheduler.advanceBy(GUARD_MS);
    expect(pendingOf(h).state).toBe('armed');
    press(h, ...NON_CONSENT_KEYS);

    expect(h.flow.keys).toEqual([]);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toEqual([]);
    expect(h.port.texts(sentBefore)).toEqual([]);
    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.state).toBe('armed');

    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });
});

describe('[T06] consent gate: single use and binding', () => {
  it('[T06] the confirmation names this call, the draft and the target version, and its readback', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);

    expect(opened.call).toBe(h.call.handle);
    expect(opened.subject).toEqual({ kind: 'draft', draftId: 'draftA' });
    expect(opened.targetVersion).toBe(4);
    expect(opened.state).toBe('reading');
    expect(opened.interruptions).toBe(0);
    expect(opened.utteranceId).not.toBeNull();
    const sent = h.tracker.lastSent();
    expect(sent?.id).toBe(opened.utteranceId);
    expect(sent?.text).toBe(READBACK_A);

    arm(h);
    press(h, '1');
    const consent = h.flow.consents[0];
    expect(consent?.id).toBe(opened.id);
    expect(consent?.call).toBe(h.call.handle);
    expect(consent?.subject).toEqual(opened.subject);
    expect(consent?.targetVersion).toBe(opened.targetVersion);
  });

  for (const ending of ['consent', 'cancel', 'expiry'] as const) {
    it(`[T06] after ${ending} no key can use the confirmation again`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      arm(h);
      if (ending === 'consent') press(h, '1');
      else if (ending === 'cancel') press(h, '2');
      else h.scheduler.advanceTo(opened.expiresAt);
      const consents = h.flow.consents.length;
      const endings = h.flow.endings.length;
      expect(consents + endings).toBe(1);
      expect(h.session.gate.pending()).toBeNull();

      press(h, '1', '2', '7', '1');
      h.scheduler.advanceBy(GUARD_MS * 2);
      press(h, '1');

      expect(h.flow.consents).toHaveLength(consents);
      expect(h.flow.endings).toHaveLength(endings);
      expect(h.port.count(READBACK_A)).toBe(1);
      expect(h.session.gate.pending()).toBeNull();
    });
  }
});

describe('[T06] consent gate: pause cancels an unsent draft', () => {
  for (const phase of ['during the readback', 'after the gate armed'] as const) {
    it(`[T06] * ${phase} reaches the flow, which pauses: the draft ends as paused and a later 1 sends nothing`, () => {
      const h = scriptedHarness();
      h.flow.onKey = pauseOnStar;
      const opened = openDraftA(h);
      if (phase === 'after the gate armed') arm(h);
      else h.scheduler.advanceBy(500);
      const before = h.port.messages.length;

      press(h, '*');
      expect(h.flow.keys).toEqual(['*']);
      expect(h.session.paused()).toBe(true);
      expect(h.flow.reasons()).toEqual(['paused']);
      expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
      expect(h.session.gate.pending()).toBeNull();
      const configs = h.port.configs(before);
      expect(configs).toHaveLength(1);
      expect(configs[0]?.session?.interruptible).toBe('dtmf');

      // Speech is dropped while paused.
      speak(h, 'yes, send it', true);
      expect(h.flow.speeches).toEqual([]);

      press(h, '1');
      h.scheduler.advanceBy(GUARD_MS);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);

      const resumed = h.port.messages.length;
      press(h, '*');
      expect(h.session.paused()).toBe(false);
      const after = h.port.configs(resumed);
      expect(after).toHaveLength(1);
      expect(after[0]?.session?.interruptible).toBe('any');
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
      expect(h.flow.endings).toHaveLength(1);
    });
  }
});

describe('[T06] consent gate: withdrawal uses the same gate', () => {
  it('[T06] an early 1 during the withdraw offer is discarded; a fresh 1 after it finished plus the guard withdraws once', () => {
    const h = scriptedHarness();
    const opened = openConfirmation(h, (clock) =>
      withdrawalRequest(clock, { readback: WITHDRAW_OFFER }),
    );
    expect(opened.subject).toEqual({ kind: 'withdrawal', requestId: 'requestA' });
    expect(h.port.count(WITHDRAW_OFFER)).toBe(1);
    h.scheduler.advanceBy(700);

    press(h, '1');
    expect(h.flow.consents).toEqual([]);

    finishReadback(h);
    press(h, '1');
    h.scheduler.advanceBy(GUARD_MS - 1);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    h.scheduler.advanceBy(1);
    press(h, '1', '1');

    expect(h.flow.consents).toHaveLength(1);
    expect(h.flow.consents[0]?.id).toBe(opened.id);
    expect(h.flow.consents[0]?.subject).toEqual({ kind: 'withdrawal', requestId: 'requestA' });
    expect(h.flow.endings).toEqual([]);
  });

  it('[T06] 2 after the withdraw offer keeps the request: nothing is withdrawn', () => {
    const h = scriptedHarness();
    openConfirmation(h, (clock) => withdrawalRequest(clock, { readback: WITHDRAW_OFFER }));
    arm(h);

    press(h, '2');
    expect(h.flow.reasons()).toEqual(['cancelled']);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
  });

  for (const phase of [
    'while the withdraw offer still plays',
    'inside the guard window after the withdraw offer',
    'in the wait after an interrupted withdraw offer',
    'after the withdraw offer replays stopped',
  ] as const) {
    it(`[T06] 2 ${phase} keeps the request: the offer ends as cancelled at once and nothing is withdrawn`, () => {
      const h = scriptedHarness();
      const opened = openConfirmation(h, (clock) =>
        withdrawalRequest(clock, { readback: WITHDRAW_OFFER }),
      );
      const offer = readbackInFlight(h);
      switch (phase) {
        case 'while the withdraw offer still plays':
          h.scheduler.advanceBy(700);
          break;
        case 'inside the guard window after the withdraw offer':
          finishReadback(h);
          h.scheduler.advanceBy(GUARD_MS / 2);
          break;
        case 'in the wait after an interrupted withdraw offer':
          h.scheduler.advanceBy(700);
          interruptCall(h);
          break;
        case 'after the withdraw offer replays stopped':
          interruptReadbacksAlone(h, MAX_INTERRUPTED_READBACKS);
          expect(pendingOf(h).interruptions).toBe(MAX_INTERRUPTED_READBACKS);
          expect(pendingOf(h).utteranceId).toBeNull();
          break;
      }
      expect(pendingOf(h).state).toBe('reading');
      const before = h.port.messages.length;

      press(h, '2');
      expect(h.flow.reasons()).toEqual(['cancelled']);
      expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
      expect(h.flow.endings[0]?.confirmation.subject).toEqual({
        kind: 'withdrawal',
        requestId: 'requestA',
      });
      expect(h.flow.gateKeys).toEqual(['cancelled']);
      expect(h.flow.keys).toEqual([]);
      expect(h.session.gate.pending()).toBeNull();

      // Nothing comes back: the offer finishing, the guard and the wait arm and read nothing, and
      // a later 1 withdraws nothing.
      if (phase === 'while the withdraw offer still plays') h.tracker.finish(offer);
      h.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
      press(h, '1');
      h.scheduler.advanceBy(GUARD_MS);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
      expect(h.flow.endings).toHaveLength(1);
      expect(h.port.texts(before)).toEqual([]);
    });
  }
});

describe('[T06] consent gate: the call ending and a lane reset', () => {
  for (const source of ['socket', 'status'] as const satisfies readonly CallEndSource[]) {
    for (const phase of ['reading', 'waiting', 'armed'] as const) {
      it(`[T06] the call ending (${source}) while ${phase} ends the confirmation as callEnded and nothing is sent after`, () => {
        const h = scriptedHarness();
        const opened = openDraftA(h);
        if (phase === 'armed') arm(h);
        if (phase === 'waiting') {
          h.scheduler.advanceBy(300);
          interruptCall(h);
        }

        h.session.onClosed(source);
        expect(h.flow.reasons()).toEqual(['callEnded']);
        expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
        expect(h.flow.callEnds).toEqual([source]);
        expect(h.session.ended).toBe(true);
        expect(h.session.gate.pending()).toBeNull();
        const sent = h.port.messages.length;
        const speeches = h.flow.speeches.length;

        h.session.onMessage({ type: 'dtmf', digit: '1' });
        h.session.onMessage(promptMessage('yes', true));
        h.session.onMessage(INTERRUPT_MESSAGE);
        h.scheduler.advanceBy(DRAFT_LIFETIME_MS + QUIET_MS);
        h.session.onMessage({ type: 'dtmf', digit: '1' });
        h.session.onClosed(source);

        expect(h.port.messages).toHaveLength(sent);
        expect(h.flow.consents).toEqual([]);
        expect(h.flow.keys).toEqual([]);
        expect(h.flow.speeches).toHaveLength(speeches);
        expect(h.flow.endings).toHaveLength(1);
        expect(h.flow.callEnds).toEqual([source]);
      });
    }
  }

  for (const phase of ['reading', 'armed'] as const) {
    it(`[T06] a lane reset while ${phase} ends the confirmation as laneReset and nothing is sent after`, () => {
      const h = scriptedHarness();
      const opened = openConfirmation(h, (clock) => {
        // The flow learns that the lane's basket was reset, five seconds into the call.
        h.scheduler.schedule(5000, () => h.session.gate.end('laneReset'));
        return draftRequest(clock, { readback: READBACK_A });
      });
      const first = readbackInFlight(h);
      if (phase === 'armed') arm(h);

      h.scheduler.advanceTo(START_MS + 5000);
      expect(h.flow.reasons()).toEqual(['laneReset']);
      expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
      expect(h.session.gate.pending()).toBeNull();

      press(h, '1');
      // The readback of the ended confirmation finishing late arms nothing.
      if (phase === 'reading') h.tracker.finish(first);
      h.scheduler.advanceBy(QUIET_MS * 2);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
      expect(h.port.count(READBACK_A)).toBe(1);
      expect(h.flow.endings).toHaveLength(1);
    });
  }

  it('[T06] speech alone never ends a confirmation', () => {
    const h = scriptedHarness();
    const opened = openDraftA(h);

    for (const phrase of ['no', 'cancel that', 'stop', 'never mind', 'withdraw it']) {
      speak(h, phrase, false);
      interruptCall(h);
      speak(h, phrase, true);
      h.scheduler.advanceBy(400);
    }
    expect(h.flow.endings).toEqual([]);
    h.scheduler.advanceBy(QUIET_MS);
    arm(h);
    for (const phrase of ['no', 'cancel that', 'stop', 'never mind', 'withdraw it']) {
      speak(h, phrase, true);
    }
    interruptCall(h);

    expect(h.flow.endings).toEqual([]);
    expect(h.flow.consents).toEqual([]);
    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.state).toBe('armed');

    // The flow never worked out the words, so the first 1 is held: it sends nothing and has the
    // readback read again; the speech still ended nothing. Only a 1 after that reading counts.
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.gateKeys).toEqual(['held']);
    expect(h.flow.endings).toEqual([]);
    expect(pendingOf(h).state).toBe('reading');
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    arm(h);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });
});

describe('[T06] consent gate: a 1 with no confirmation', () => {
  it('[T06] a 1 before any readback is an ordinary key for the flow and sends nothing', () => {
    const h = scriptedHarness();
    h.session.start();
    settle(h);

    press(h, '1');
    expect(h.flow.keys).toEqual(['1']);
    expect(h.flow.consents).toEqual([]);
    expect(h.session.gate.pending()).toBeNull();
    expect(h.port.texts()).toEqual([]);
  });

  it('[T06] a 1 pressed while the caller speaks a request does not count for the readback that follows', () => {
    const h = scriptedHarness();
    h.flow.onSpeech = (text, session) => {
      if (text === 'change the coffee to one') {
        session.gate.begin(draftRequest(h.scheduler, { readback: READBACK_A }));
      }
    };
    h.session.start();
    settle(h);

    speak(h, 'change the', false);
    press(h, '1');
    speak(h, 'change the coffee to one', true);
    expect(h.flow.keys).toEqual(['1']);
    const opened = pendingOf(h);

    arm(h);
    h.scheduler.advanceBy(1000);
    expect(h.flow.consents).toEqual([]);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });
});

describe('[T06] consent gate: a request made by keypad while speech is paused', () => {
  /** Pauses on `*` and opens a confirmation from `#`, as the guided keypad request does. */
  function pausedKeypadRequest(): Scripted {
    const h = scriptedHarness();
    h.flow.onKey = (key, session) => {
      pauseOnStar(key, session);
      if (key === '#') session.gate.begin(draftRequest(h.scheduler, { readback: READBACK_A }));
    };
    h.session.start();
    settle(h);
    press(h, '*');
    expect(h.session.paused()).toBe(true);
    press(h, '#');
    expect(h.port.count(READBACK_A)).toBe(1);
    return h;
  }

  it('[T06] prompts while paused change nothing during the readback or the guard window; the finish plus the guard arms it and a fresh 1 consents once', () => {
    const h = pausedKeypadRequest();
    const opened = pendingOf(h);
    const first = readbackInFlight(h);
    h.scheduler.advanceBy(300);

    speak(h, 'yes', false);
    speak(h, 'yes, send it', true);
    h.scheduler.advanceBy(QUIET_MS);
    let pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.state).toBe('reading');
    expect(pending.interruptions).toBe(0);
    expect(pending.utteranceId).toBe(first);
    expect(h.port.count(READBACK_A)).toBe(1);

    h.tracker.finish(first);
    h.scheduler.advanceBy(100);
    speak(h, 'send', false);
    speak(h, 'send', true);
    pending = pendingOf(h);
    expect(pending.interruptions).toBe(0);
    expect(pending.utteranceId).toBe(first);

    h.scheduler.advanceBy(GUARD_MS - 100);
    pending = pendingOf(h);
    expect(pending.state).toBe('armed');
    expect(h.port.count(READBACK_A)).toBe(1);
    expect(h.flow.speeches).toEqual([]);
    expect(h.flow.endings).toEqual([]);
    expect(h.flow.consents).toEqual([]);

    press(h, '1', '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
  });

  it('[T06] an interrupt message while paused still loses the readback, which is read again when the hold wait runs out', () => {
    const h = pausedKeypadRequest();
    const opened = pendingOf(h);
    const first = readbackInFlight(h);
    h.scheduler.advanceBy(300);

    interruptCall(h);
    let pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.utteranceId).toBeNull();
    expect(pending.interruptions).toBe(1);
    expect(h.flow.endings).toEqual([]);

    h.tracker.finish(first);
    h.scheduler.advanceBy(GUARD_MS);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);

    // While paused no prompt reports the end of the caller's utterance, so the hold wait runs out.
    h.scheduler.advanceBy(HOLD_WAIT_MS - GUARD_MS - 1);
    expect(h.port.count(READBACK_A)).toBe(1);
    h.scheduler.advanceBy(1);
    expect(h.port.count(READBACK_A)).toBe(2);
    pending = pendingOf(h);
    expect(pending.utteranceId).not.toBeNull();
    expect(pending.utteranceId).not.toBe(first);

    arm(h);
    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
    expect(h.flow.speeches).toEqual([]);
  });
});

describe('[T06] consent gate: ending the call deliberately', () => {
  for (const phase of ['reading', 'armed'] as const) {
    it(`[T06] the flow ending the call from a key while ${phase} ends the confirmation as callEnded, and a 1 before the socket closes sends nothing`, () => {
      const h = scriptedHarness();
      // In this flow `*` hangs up; `*` is the one key the gate always leaves to the flow.
      h.flow.onKey = (key, session) => {
        if (key === '*') session.end();
      };
      const opened = openDraftA(h);
      if (phase === 'armed') arm(h);
      else h.scheduler.advanceBy(500);

      press(h, '*');
      expect(h.flow.reasons()).toEqual(['callEnded']);
      expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
      expect(h.session.gate.pending()).toBeNull();

      press(h, '1');
      h.scheduler.advanceBy(QUIET_MS * 2);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
      expect(h.flow.endings).toHaveLength(1);
      expect(h.port.count(READBACK_A)).toBe(1);
    });
  }

  it('[T06] the flow ending the call from the consent of an earlier confirmation ends the next one, still reading, as callEnded', () => {
    const h = scriptedHarness();
    h.flow.onConsented = (confirmation, session) => {
      if (confirmation.subject.kind !== 'draft') return;
      session.gate.begin(
        withdrawalRequest(h.scheduler, { readback: WITHDRAW_OFFER, requestId: 'requestB' }),
      );
      session.end();
    };
    const first = openDraftA(h);
    arm(h);

    press(h, '1');
    expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([first.id]);
    expect(h.flow.reasons()).toEqual(['callEnded']);
    expect(h.flow.endings[0]?.confirmation.subject).toEqual({
      kind: 'withdrawal',
      requestId: 'requestB',
    });
    expect(h.session.gate.pending()).toBeNull();

    press(h, '1');
    h.scheduler.advanceBy(GUARD_MS * 2);
    press(h, '1');
    expect(h.flow.consents).toHaveLength(1);
    expect(h.flow.endings).toHaveLength(1);
  });

  it('[T06] a confirmation begun after the call was ended opens nothing, reads nothing back and cannot be consented', () => {
    const h = scriptedHarness();
    const refused: Confirmation[] = [];
    h.flow.onKey = (key, session) => {
      if (key === '0') session.end();
      if (key === '#') {
        refused.push(session.gate.begin(draftRequest(h.scheduler, { readback: READBACK_A })));
      }
    };
    h.session.start();
    settle(h);

    press(h, '0');
    press(h, '#');
    expect(refused).toHaveLength(1);
    expect(refused[0]?.state).toBe('cancelled');
    expect(h.session.gate.pending()).toBeNull();
    expect(h.flow.reasons()).toEqual(['callEnded']);

    press(h, '1');
    h.scheduler.advanceBy(QUIET_MS * 2);
    press(h, '1');
    expect(h.port.count(READBACK_A)).toBe(0);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toHaveLength(1);
    expect(h.session.gate.pending()).toBeNull();
  });

  it('[T06] a confirmation begun after the call is over opens nothing, reads nothing back and is not reported', () => {
    const h = scriptedHarness();
    const refused: Confirmation[] = [];
    h.flow.onStarted = (session) => {
      // Work the flow started earlier finishes after the call is over.
      h.scheduler.schedule(5000, () => {
        refused.push(session.gate.begin(draftRequest(h.scheduler, { readback: READBACK_A })));
      });
    };
    h.session.start();
    settle(h);
    h.scheduler.advanceBy(1000);
    h.session.onClosed('status');
    const sent = h.port.messages.length;

    h.scheduler.advanceBy(4000);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.state).toBe('cancelled');
    expect(h.session.gate.pending()).toBeNull();

    h.session.onMessage({ type: 'dtmf', digit: '1' });
    h.scheduler.advanceBy(QUIET_MS * 2);
    expect(h.port.messages).toHaveLength(sent);
    expect(h.port.count(READBACK_A)).toBe(0);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toEqual([]);
  });
});
