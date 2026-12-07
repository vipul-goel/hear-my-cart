import {
  CallHandleSchema,
  CallSidSchema,
  DraftIdSchema,
  VersionSchema,
  type Version,
} from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  createLineCapture,
  createLogger,
  joinSeparatedDigits,
  type LineCapture,
} from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type {
  CallEndSource,
  DtmfKey,
  OutboundRelayMessage,
  RelayCallMessage,
  RelaySocketPort,
} from '../../twilio/types.js';
import {
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
} from '../playback/index.js';
import type {
  CallFlow,
  CallSession,
  CollectedDigits,
  Confirmation,
  ConfirmationEndReason,
  ConfirmationRequest,
  ConsumedKeyResult,
  PlaybackTracker,
  ScriptedPlaybackTracker,
  SpeechTurn,
} from '../types.js';
import {
  ERRORS_FOR_FEED_LOSS,
  MAX_COUNTED_EARLY_MESSAGES,
  createCallSession,
} from './call-session.js';

const GUARD_MS = 300;
const QUIET_MS = 1_500;
const COALESCE_MS = 750;
const DRAFT_LIFE_MS = 45_000;

const WELCOME = 'Welcome. Press 2 for a staffed checkout.';
const READBACK = 'Ask the cashier to change two packets to one? Press 1 after the prompt.';
const UNCERTAIN = 'I could not confirm that the message finished playing, so nothing was sent.';
const STOPPED = 'The message was interrupted three times, so nothing was sent.';
const FEED_LOSS = 'There is a connection problem.';

/* ------------------------------------------------------------------------------------------ *
 * Harness
 * ------------------------------------------------------------------------------------------ */

interface FakePort extends RelaySocketPort {
  readonly sent: OutboundRelayMessage[];
  open: boolean;
}

function fakePort(): FakePort {
  const port: FakePort = {
    sent: [],
    open: true,
    send(message: OutboundRelayMessage): boolean {
      if (!port.open) return false;
      port.sent.push(message);
      return true;
    },
    close(): void {
      port.open = false;
    },
  };
  return port;
}

type FlowCall =
  | { readonly step: 'started' }
  | { readonly step: 'key'; readonly key: DtmfKey }
  | { readonly step: 'digitsCollected'; readonly entry: CollectedDigits }
  | { readonly step: 'speech'; readonly turn: SpeechTurn }
  | { readonly step: 'consented'; readonly confirmation: Confirmation }
  | {
      readonly step: 'confirmationEnded';
      readonly confirmation: Confirmation;
      readonly reason: ConfirmationEndReason;
    }
  | {
      readonly step: 'gateKey';
      readonly result: ConsumedKeyResult;
      readonly pending: Confirmation | null;
    }
  | { readonly step: 'ended'; readonly source: CallEndSource };

/** What the test flow does besides recording each call. Set by each test. */
interface Behaviour {
  started?: (session: CallSession) => void;
  key?: (key: DtmfKey, session: CallSession) => void;
  digitsCollected?: (entry: CollectedDigits, session: CallSession) => void;
  speech?: (turn: SpeechTurn, session: CallSession) => void;
  consented?: (confirmation: Confirmation, session: CallSession) => void;
  confirmationEnded?: (
    confirmation: Confirmation,
    reason: ConfirmationEndReason,
    session: CallSession,
  ) => void;
  gateKey?: (result: ConsumedKeyResult, pending: Confirmation | null, session: CallSession) => void;
  ended?: (source: CallEndSource, session: CallSession) => void;
}

interface Harness {
  readonly session: CallSession;
  readonly scheduler: FakeScheduler;
  readonly port: FakePort;
  readonly tracker: PlaybackTracker;
  readonly capture: LineCapture;
  readonly calls: FlowCall[];
  readonly behaviour: Behaviour;
  readonly callSid: string;
  /** The deepest the flow was ever entered: 1 means never while already running. */
  readonly maxDepth: () => number;
  readonly tokens: () => string[];
  readonly types: () => string[];
  readonly steps: () => string[];
  readonly deliver: (wire: Record<string, unknown>) => void;
  readonly press: (keys: string) => void;
  readonly speak: (text: string, final?: boolean) => void;
  readonly request: (overrides?: Partial<ConfirmationRequest>) => ConfirmationRequest;
  /** Sends what is due and declares that the readback in flight finished playing. */
  readonly finishReadback: () => void;
  version: Version | null;
}

type TrackerName = 'scripted' | 'fail-closed' | 'event';

interface HarnessOptions {
  readonly tracker?: TrackerName | PlaybackTracker;
  readonly start?: boolean;
  /** True gives the test flow a `gateKey`, so the session reports consumed keys to it. */
  readonly reportKeys?: boolean;
}

function harness(options: HarnessOptions = {}): Harness {
  const scheduler = createFakeScheduler(1_000_000);
  const port = fakePort();
  const capture = createLineCapture();
  const handle = CallHandleSchema.parse('callhandle');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  // Built at run time: a well-formed identifier, never a real one.
  const callSid = 'CA' + 'f'.repeat(32);
  const tracker: PlaybackTracker =
    typeof options.tracker === 'object'
      ? options.tracker
      : options.tracker === 'fail-closed'
        ? createFailClosedPlaybackTracker()
        : options.tracker === 'event'
          ? createEventPlaybackTracker({ clock: scheduler, logger })
          : createScriptedPlaybackTracker();
  const calls: FlowCall[] = [];
  const behaviour: Behaviour = {};
  let depth = 0;
  let deepest = 0;

  const enter = (record: FlowCall, then: () => void): void => {
    depth += 1;
    deepest = Math.max(deepest, depth);
    try {
      calls.push(record);
      then();
    } finally {
      depth -= 1;
    }
  };

  const keyReports: Pick<CallFlow, 'gateKey'> =
    options.reportKeys === true
      ? {
          gateKey: (result, pending, session) =>
            enter({ step: 'gateKey', result, pending }, () =>
              behaviour.gateKey?.(result, pending, session),
            ),
        }
      : {};

  const flow: CallFlow = {
    ...keyReports,
    prompts: {
      consentUncertain: () => UNCERTAIN,
      readbackStopped: () => STOPPED,
      feedLoss: () => FEED_LOSS,
    },
    started: (session) => enter({ step: 'started' }, () => behaviour.started?.(session)),
    key: (key, session) => enter({ step: 'key', key }, () => behaviour.key?.(key, session)),
    digitsCollected: (entry, session) =>
      enter({ step: 'digitsCollected', entry }, () => behaviour.digitsCollected?.(entry, session)),
    speech: (turn, session) =>
      enter({ step: 'speech', turn }, () => behaviour.speech?.(turn, session)),
    consented: (confirmation, session) =>
      enter({ step: 'consented', confirmation }, () =>
        behaviour.consented?.(confirmation, session),
      ),
    confirmationEnded: (confirmation, reason, session) =>
      enter({ step: 'confirmationEnded', confirmation, reason }, () =>
        behaviour.confirmationEnded?.(confirmation, reason, session),
      ),
    ended: (source, session) =>
      enter({ step: 'ended', source }, () => behaviour.ended?.(source, session)),
  };

  const session = createCallSession({
    call: { handle, callSid: CallSidSchema.parse(callSid) },
    port,
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: { consentGuardMs: GUARD_MS, alertQuietMs: QUIET_MS, coalesceMs: COALESCE_MS },
    tracker,
    flow,
  });

  const h: Harness = {
    session,
    scheduler,
    port,
    tracker,
    capture,
    calls,
    behaviour,
    callSid,
    version: VersionSchema.parse(5),
    maxDepth: () => deepest,
    tokens: () => port.sent.flatMap((message) => (message.type === 'text' ? [message.token] : [])),
    types: () => port.sent.map((message) => message.type),
    steps: () => calls.map((call) => call.step),
    deliver(wire) {
      const message = relayMessages.parseInbound(JSON.stringify(wire));
      if (message.type === 'setup') throw new Error('not a call message');
      session.onMessage(message);
    },
    press(keys) {
      for (const key of keys) h.deliver({ type: 'dtmf', digit: key });
    },
    speak(text, final = true) {
      h.deliver({ type: 'prompt', voicePrompt: text, last: final });
    },
    request: (overrides = {}) => ({
      subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
      targetVersion: VersionSchema.parse(5),
      currentTargetVersion: () => h.version,
      readback: () => READBACK,
      expiresAt: scheduler.now() + DRAFT_LIFE_MS,
      ...overrides,
    }),
    finishReadback() {
      scheduler.advanceBy(0);
      const id = session.gate.pending()?.utteranceId;
      if (id === null || id === undefined) throw new Error('no readback in flight');
      (tracker as ScriptedPlaybackTracker).finish(id);
    },
  };
  if (options.start !== false) session.start();
  return h;
}

/** Opens a confirmation from the flow's side, as the flow would from a speech turn. */
function openConfirmation(h: Harness, overrides: Partial<ConfirmationRequest> = {}): Confirmation {
  const confirmation = h.session.gate.begin(h.request(overrides));
  h.scheduler.advanceBy(0);
  return confirmation;
}

function armedConfirmation(h: Harness): Confirmation {
  const confirmation = openConfirmation(h);
  h.finishReadback();
  h.scheduler.advanceBy(GUARD_MS);
  expect(h.session.gate.pending()?.state).toBe('armed');
  return confirmation;
}

const keysToFlow = (h: Harness): string[] =>
  h.calls.flatMap((call) => (call.step === 'key' ? [call.key] : []));

/* ------------------------------------------------------------------------------------------ *
 * Tests
 * ------------------------------------------------------------------------------------------ */

describe('[F05] call session: starting', () => {
  it('[F05] says nothing until start, then calls the flow once', () => {
    const h = harness({ start: false });
    h.behaviour.started = (session) => {
      session.speech.say({ priority: 'answer', render: () => WELCOME });
    };
    h.scheduler.advanceBy(10_000);
    expect(h.port.sent).toEqual([]);
    expect(h.calls).toEqual([]);
    h.session.start();
    h.session.start();
    expect(h.steps()).toEqual(['started']);
    h.scheduler.advanceBy(0);
    expect(h.port.sent).toEqual([{ type: 'text', token: WELCOME, last: true }]);
  });

  it('[F05] shows the flow its handle and parts', () => {
    const h = harness();
    expect(h.session.handle).toBe('callhandle');
    expect(h.session.playback).toBe(h.tracker);
    expect(h.session.ended).toBe(false);
    expect(h.session.paused()).toBe(false);
    expect(h.session.input.mode()).toBe('menu');
    expect(h.session.turns.current()).toBeNull();
    expect(h.session.gate.pending()).toBeNull();
    expect(Object.isFrozen(h.session)).toBe(true);
  });

  it('[T06] messages that arrive before start are dropped: a held key never counts later', () => {
    const seen: string[] = [];
    const inner = createFailClosedPlaybackTracker();
    const recording: PlaybackTracker = {
      variant: inner.variant,
      utteranceSent: (utterance) => inner.utteranceSent(utterance),
      observe: (message) => {
        seen.push(message.type);
        inner.observe(message);
      },
      answer: (id) => inner.answer(id),
      onChange: (listener) => inner.onChange(listener),
      observedShapes: () => inner.observedShapes(),
    };
    const h = harness({ start: false, tracker: recording });
    h.press('13');
    h.speak('yes send it');
    h.deliver({ type: 'interrupt' });
    expect(h.calls).toEqual([]);
    h.session.start();
    h.scheduler.advanceBy(10_000);
    // Nothing that came before the start reached the flow, the gate or a turn.
    expect(h.steps()).toEqual(['started']);
    expect(h.session.turns.current()).toBeNull();
    // The tracker still saw each one, in order, as it sees every inbound message.
    expect(seen).toEqual(['dtmf', 'dtmf', 'prompt', 'interrupt']);
    const dropped = h.capture.records().filter((r) => r.event === 'earlyMessagesDropped');
    expect(dropped).toEqual([expect.objectContaining({ count: 4, call: 'callhandle' })]);
    // Keys after the start are handled as usual.
    h.press('3');
    expect(keysToFlow(h)).toEqual(['3']);
  });

  it('[T15] the count of dropped messages in the log never reaches four digits', () => {
    const h = harness({ start: false });
    for (let count = 0; count < MAX_COUNTED_EARLY_MESSAGES + 50; count += 1) h.press('5');
    h.session.start();
    const dropped = h.capture.records().filter((r) => r.event === 'earlyMessagesDropped');
    expect(dropped).toEqual([expect.objectContaining({ count: MAX_COUNTED_EARLY_MESSAGES })]);
    expect(joinSeparatedDigits(h.capture.textWithoutOwnedNumbers())).not.toMatch(/\p{Nd}{4,}/u);
    expect(h.steps()).toEqual(['started']);
  });
});

describe('[T06] call session: keys and the consent gate', () => {
  it('[T06] with no confirmation pending, 1 goes to the flow and never consents', () => {
    const h = harness();
    h.press('1');
    expect(keysToFlow(h)).toEqual(['1']);
    expect(h.steps()).not.toContain('consented');
    expect(h.session.gate.pending()).toBeNull();
  });

  it('[T06] keys the gate consumes never reach the flow; star is left to it', () => {
    const h = harness();
    openConfirmation(h);
    h.press('1273#0');
    expect(keysToFlow(h)).toEqual([]);
    h.press('*');
    expect(keysToFlow(h)).toEqual(['*']);
    expect(h.steps()).not.toContain('consented');
  });

  it('[T06] a fresh 1 after the readback finished and the guard window consents once', () => {
    const h = harness();
    openConfirmation(h);
    h.finishReadback();
    h.scheduler.advanceBy(GUARD_MS - 1);
    h.press('1');
    expect(h.steps()).not.toContain('consented');
    h.scheduler.advanceBy(1);
    h.press('1');
    h.press('1');
    const consents = h.calls.filter((call) => call.step === 'consented');
    expect(consents).toHaveLength(1);
    // The second 1 found nothing pending and went to the flow as an ordinary key.
    expect(keysToFlow(h)).toEqual(['1']);
    expect(h.steps()).not.toContain('confirmationEnded');
  });

  it('[T06] with the fail-closed tracker the caller is re-prompted and nothing is ever sent', () => {
    const h = harness({ tracker: 'fail-closed' });
    openConfirmation(h);
    h.press('1');
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual([READBACK, UNCERTAIN, READBACK]);
    for (let round = 0; round < 10; round += 1) {
      h.scheduler.advanceBy(GUARD_MS * 3);
      h.press('1');
    }
    expect(h.steps()).not.toContain('consented');
  });

  it('[T06] the gate is built with the configured guard and quiet windows', () => {
    const h = harness();
    openConfirmation(h);
    h.speak('what is the total');
    h.scheduler.advanceBy(QUIET_MS - 1);
    expect(h.tokens()).toEqual([READBACK]);
    h.scheduler.advanceBy(1);
    expect(h.tokens()).toEqual([READBACK, READBACK]);
  });

  it('[T12] keys the gate leaves go to a digit entry before the flow', () => {
    const h = harness({ start: false });
    h.behaviour.started = (session) => {
      session.input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    };
    h.session.start();
    h.press('35#');
    expect(keysToFlow(h)).toEqual([]);
    expect(h.calls).toContainEqual({
      step: 'digitsCollected',
      entry: { mode: 'quantityDigits', digits: '35' },
    });
    h.session.input.setMode('menu');
    h.press('3');
    expect(keysToFlow(h)).toEqual(['3']);
  });

  it('[T06] with a confirmation pending, the keys the gate consumes never reach a digit entry', () => {
    const h = harness({ start: false });
    h.behaviour.started = (session) => {
      session.input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    };
    h.session.start();
    openConfirmation(h);
    h.press('12#');
    expect(h.steps()).toEqual(['started']);
  });
});

describe('[T06] call session: speech never consents', () => {
  it('[T06] a spoken yes after the readback is speech, not consent', () => {
    const h = harness();
    armedConfirmation(h);
    h.speak('yes send it');
    expect(h.steps()).toContain('speech');
    expect(h.steps()).not.toContain('consented');
    // An armed confirmation stays armed: only a key 1 sends.
    expect(h.session.gate.pending()?.state).toBe('armed');
  });

  it('[T06] speech during the readback loses it; it is read again after the quiet window', () => {
    const h = harness();
    openConfirmation(h);
    h.speak('yes', false);
    expect(h.session.gate.pending()).toMatchObject({ utteranceId: null, interruptions: 1 });
    h.speak('yes');
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.tokens()).toEqual([READBACK, READBACK]);
    expect(h.steps()).not.toContain('consented');
    expect(h.steps()).not.toContain('confirmationEnded');
  });

  it('[T06] a new request in speech replaces the draft; only a fresh 1 after its readback sends', () => {
    const h = harness();
    const first = openConfirmation(h);
    h.behaviour.speech = (_turn, session) => {
      session.gate.begin(
        h.request({ readback: () => 'Remove the coffee? Press 1 after the prompt.' }),
      );
    };
    h.speak('actually remove them');
    expect(h.steps()).toEqual(['started', 'speech', 'confirmationEnded']);
    expect(h.calls[2]).toMatchObject({
      step: 'confirmationEnded',
      reason: 'replaced',
      confirmation: { id: first.id },
    });
    h.finishReadback();
    h.scheduler.advanceBy(GUARD_MS);
    h.press('1');
    expect(h.calls.filter((call) => call.step === 'consented')).toHaveLength(1);
  });
});

describe('[T12] call session: prompts, turns and interruptions', () => {
  it('[T12] a partial prompt starts no turn and reaches no flow method', () => {
    const h = harness();
    h.speak('what is the', false);
    expect(h.session.turns.current()).toBeNull();
    expect(h.steps()).toEqual(['started']);
  });

  it('[T12] a final prompt starts a new turn that invalidates the one before', () => {
    const h = harness();
    h.session.input.setMode('conversation');
    h.speak('what is the total');
    h.speak('no, the price of tea');
    const turns = h.calls.flatMap((call) => (call.step === 'speech' ? [call.turn] : []));
    expect(turns.map((turn) => turn.text)).toEqual(['what is the total', 'no, the price of tea']);
    expect(turns.map((turn) => turn.mode)).toEqual(['conversation', 'conversation']);
    expect(turns[0]?.turn.isCurrent()).toBe(false);
    expect(turns[0]?.turn.signal.aborted).toBe(true);
    expect(turns[1]?.turn.isCurrent()).toBe(true);
  });

  it('[T12] an interruption invalidates the live turn, so a late model reply cannot act', () => {
    const h = harness();
    h.speak('what is the price of rice');
    const turn = (h.calls[1] as { turn: SpeechTurn }).turn.turn;
    h.deliver({ type: 'interrupt' });
    expect(
      turn.act(() => h.session.speech.say({ priority: 'answer', render: () => 'stale' })),
    ).toBe(false);
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual([]);
  });

  it('[T12] an interrupt message interrupts the readback, paused or not', () => {
    const h = harness();
    openConfirmation(h);
    h.deliver({ type: 'interrupt' });
    expect(h.session.gate.pending()?.interruptions).toBe(1);

    const paused = harness();
    paused.session.setPaused(true);
    // Pausing ended nothing here: no confirmation was pending yet.
    openConfirmation(paused);
    paused.deliver({ type: 'interrupt' });
    expect(paused.session.gate.pending()?.interruptions).toBe(1);
  });

  it('[T12] a turn action runs while current, and flow calls it causes come after it', () => {
    const h = harness();
    openConfirmation(h);
    h.speak('remove the bread');
    const turn = (h.calls.at(-1) as { turn: SpeechTurn }).turn.turn;
    const order: string[] = [];
    h.behaviour.confirmationEnded = () => order.push('flow');
    const ran = turn.act(() => {
      h.session.gate.begin(h.request());
      order.push('action');
    });
    expect(ran).toBe(true);
    expect(order).toEqual(['action', 'flow']);
  });
});

describe('[T12] call session: pause mode', () => {
  it('[T12] pausing invalidates the turn, ends the pending confirmation and stops voice interruption', () => {
    const h = harness();
    openConfirmation(h);
    h.speak('remove the coffee');
    const turn = (h.calls.at(-1) as { turn: SpeechTurn }).turn.turn;
    h.session.setPaused(true);
    h.session.setPaused(true);
    expect(h.session.paused()).toBe(true);
    expect(turn.isCurrent()).toBe(false);
    expect(h.calls.at(-1)).toMatchObject({ step: 'confirmationEnded', reason: 'paused' });
    expect(h.session.gate.pending()).toBeNull();
    const configs = h.port.sent.filter((message) => message.type === 'config');
    expect(configs).toEqual([{ type: 'config', session: { interruptible: 'dtmf' } }]);
    // A later 1 sends nothing.
    h.press('1');
    expect(h.steps()).not.toContain('consented');
    h.session.setPaused(false);
    expect(h.port.sent.filter((message) => message.type === 'config')).toEqual([
      { type: 'config', session: { interruptible: 'dtmf' } },
      { type: 'config', session: { interruptible: 'any' } },
    ]);
  });

  it('[T12] while paused, prompts are dropped: no turn, no flow call, no interruption', () => {
    const h = harness();
    h.session.setPaused(true);
    openConfirmation(h);
    h.speak('remove the coffee', false);
    h.speak('remove the coffee');
    expect(h.steps()).toEqual(['started']);
    expect(h.session.turns.current()).toBeNull();
    expect(h.session.gate.pending()).toMatchObject({ interruptions: 0 });
    expect(h.session.gate.pending()?.utteranceId).not.toBeNull();
  });

  it('[T12] keys keep working in pause, and the session never pauses on its own', () => {
    const h = harness();
    h.behaviour.key = (key, session) => {
      if (key === '*') session.setPaused(!session.paused());
    };
    h.press('*');
    expect(h.session.paused()).toBe(true);
    h.press('3');
    expect(keysToFlow(h)).toEqual(['*', '3']);
    h.press('*');
    expect(h.session.paused()).toBe(false);
    h.speak('anything at all');
    h.deliver({ type: 'interrupt' });
    expect(h.session.paused()).toBe(false);
  });

  it('[F03] alerts are not spoken in pause; outcomes are', () => {
    const h = harness();
    h.session.setPaused(true);
    h.session.speech.say({ priority: 'alert', render: () => 'Coffee was scanned again.' });
    h.session.speech.say({ priority: 'outcome', render: () => 'The cashier changed coffee.' });
    h.scheduler.advanceBy(10_000);
    expect(h.tokens()).toEqual(['The cashier changed coffee.']);
  });

  it('[F03] an alert waits while the caller speaks and for the quiet window after', () => {
    const h = harness();
    h.speak('what is', false);
    h.session.speech.say({ priority: 'alert', render: () => 'Coffee was scanned again.' });
    h.scheduler.advanceBy(QUIET_MS - 1);
    expect(h.tokens()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.tokens()).toEqual(['Coffee was scanned again.']);
  });

  it('[T12] an interrupted outcome is said again at the next pause and on repeat', () => {
    const h = harness();
    h.session.speech.say({ priority: 'outcome', render: () => 'Coffee is now one packet.' });
    h.scheduler.advanceBy(0);
    h.deliver({ type: 'interrupt' });
    h.session.speech.say({ priority: 'alert', render: () => 'an alert' });
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.tokens()).toEqual([
      'Coffee is now one packet.',
      'Coffee is now one packet.',
      'an alert',
    ]);

    // On repeat: the interrupted outcome is said at once, before the repeated answer.
    const r = harness();
    let total = 'one thousand one hundred and forty rupees';
    r.session.speech.say({ priority: 'answer', render: () => `The total is ${total}.` });
    r.session.speech.say({ priority: 'outcome', render: () => 'Coffee is now one packet.' });
    r.scheduler.advanceBy(0);
    r.deliver({ type: 'interrupt' });
    total = 'nine hundred rupees';
    expect(r.session.speech.repeat()).not.toBeNull();
    r.scheduler.advanceBy(0);
    expect(r.tokens()).toEqual([
      'Coffee is now one packet.',
      'The total is one thousand one hundred and forty rupees.',
      'Coffee is now one packet.',
      'The total is nine hundred rupees.',
    ]);
    // It was said once, not again when the quiet window ends.
    r.scheduler.advanceBy(QUIET_MS);
    expect(r.tokens()).toHaveLength(4);
  });
});

describe('[T12] call session: platform errors', () => {
  it('[T12] an error is recorded without values and the unsent speech is queued again', () => {
    const h = harness();
    h.session.speech.say({ priority: 'answer', render: () => 'The total is nine hundred rupees.' });
    h.scheduler.advanceBy(0);
    h.deliver({ type: 'error', description: 'Invalid message: The total is nine hundred' });
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual([
      'The total is nine hundred rupees.',
      'The total is nine hundred rupees.',
    ]);
    const records = h.capture.records().filter((record) => record.event === 'relayError');
    expect(records).toEqual([expect.objectContaining({ call: 'callhandle', relayType: 'error' })]);
    expect(h.capture.textWithoutOwnedNumbers()).not.toContain('nine hundred');
  });

  it('[T13] three errors in a row give the feed-loss notice, ahead of a waiting answer', () => {
    const h = harness();
    for (let count = 0; count < ERRORS_FOR_FEED_LOSS; count += 1) h.deliver({ type: 'error' });
    h.session.speech.say({ priority: 'answer', render: () => 'an answer' });
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual([FEED_LOSS, 'an answer']);
  });

  it('[T12] another message between errors starts the count again', () => {
    const h = harness();
    h.deliver({ type: 'error' });
    h.deliver({ type: 'error' });
    h.deliver({ type: 'info', name: 'agentSpeaking', value: 'on' });
    h.deliver({ type: 'error' });
    h.deliver({ type: 'error' });
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual([]);
    h.deliver({ type: 'error' });
    h.deliver({ type: 'error' });
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual([FEED_LOSS]);
  });

  it('[T13] the notice is said once per run of errors, and again after a new run of three', () => {
    const h = harness();
    for (let count = 0; count < 6; count += 1) h.deliver({ type: 'error' });
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual([FEED_LOSS]);
    h.press('3');
    for (let count = 0; count < ERRORS_FOR_FEED_LOSS; count += 1) h.deliver({ type: 'error' });
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual([FEED_LOSS, FEED_LOSS]);
  });
});

describe('[F05] call session: the playback tracker sees every message', () => {
  it('[F05] every inbound message is shown to the tracker, in order, paused or not', () => {
    const seen: string[] = [];
    const inner = createFailClosedPlaybackTracker();
    const recording: PlaybackTracker = {
      variant: inner.variant,
      utteranceSent: (utterance) => inner.utteranceSent(utterance),
      observe: (message) => {
        seen.push(message.type);
        inner.observe(message);
      },
      answer: (id) => inner.answer(id),
      onChange: (listener) => inner.onChange(listener),
      observedShapes: () => inner.observedShapes(),
    };
    const h = harness({ tracker: recording });
    h.press('3');
    h.speak('hello', false);
    h.speak('hello');
    h.deliver({ type: 'interrupt' });
    h.deliver({ type: 'error' });
    h.session.setPaused(true);
    h.speak('dropped while paused');
    h.deliver({ type: 'info', name: 'agentSpeaking', value: 'off' });
    h.deliver({ type: 'tokensPlayed', value: 'x' });
    expect(seen).toEqual([
      'dtmf',
      'prompt',
      'prompt',
      'interrupt',
      'error',
      'prompt',
      'info',
      'observed',
    ]);
  });

  it('[F05] info and observed messages reach nothing but the tracker', () => {
    const h = harness({ tracker: 'fail-closed' });
    openConfirmation(h);
    h.deliver({ type: 'info', name: 'agentSpeaking', value: 'off' });
    h.deliver({ type: 'tokensPlayed', value: 'x' });
    expect(h.steps()).toEqual(['started']);
    expect(h.session.gate.pending()?.interruptions).toBe(0);
    expect(h.session.playback.observedShapes()).toEqual([
      { reportedType: null, fieldNames: ['name', 'value'] },
      { reportedType: 'tokensPlayed', fieldNames: ['type', 'value'] },
    ]);
  });
});

describe('[F05] call session: ending the call', () => {
  it('[F05] end sends the queued speech, then the end message once; nothing after', () => {
    const h = harness();
    h.session.speech.say({ priority: 'answer', render: () => 'Goodbye.' });
    h.session.end();
    h.session.end();
    h.scheduler.advanceBy(0);
    expect(h.types()).toEqual(['text', 'end']);
    h.session.speech.say({ priority: 'answer', render: () => 'too late' });
    h.session.setPaused(true);
    h.scheduler.advanceBy(10_000);
    expect(h.types()).toEqual(['text', 'end']);
    expect(h.session.ended).toBe(false);
  });

  it('[F05] the end of the call ends the confirmation, then tells the flow once', () => {
    const h = harness();
    const confirmation = openConfirmation(h);
    h.speak('what is the total');
    const turn = (h.calls.at(-1) as { turn: SpeechTurn }).turn.turn;
    h.session.speech.say({ priority: 'alert', render: () => 'held' });
    h.session.onClosed('socket');
    h.session.onClosed('status');
    expect(h.session.ended).toBe(true);
    expect(h.calls.slice(-2)).toMatchObject([
      { step: 'confirmationEnded', reason: 'callEnded', confirmation: { id: confirmation.id } },
      { step: 'ended', source: 'socket' },
    ]);
    expect(turn.isCurrent()).toBe(false);
    expect(h.scheduler.pendingCount()).toBe(0);
    const sentBefore = h.port.sent.length;
    h.press('1');
    h.speak('hello');
    h.session.speech.say({ priority: 'answer', render: () => 'after the end' });
    h.session.end();
    h.scheduler.advanceBy(60_000);
    expect(h.port.sent).toHaveLength(sentBefore);
    expect(h.steps().filter((step) => step === 'ended')).toHaveLength(1);
  });

  it('[T06] end ends an armed confirmation at once: a 1 before the socket closes sends nothing', () => {
    const h = harness();
    const confirmation = armedConfirmation(h);
    h.session.end();
    expect(h.calls.at(-1)).toMatchObject({
      step: 'confirmationEnded',
      reason: 'callEnded',
      confirmation: { id: confirmation.id, state: 'cancelled' },
    });
    expect(h.session.gate.pending()).toBeNull();
    h.press('1');
    expect(h.steps()).not.toContain('consented');
    // With nothing pending, the 1 is an ordinary key for the flow.
    expect(keysToFlow(h)).toEqual(['1']);
    h.scheduler.advanceBy(0);
    expect(h.types().at(-1)).toBe('end');
  });

  it('[T06] after end, a begin opens nothing and reads nothing back, and the flow hears it ended', () => {
    const h = harness();
    h.session.end();
    const refused = h.session.gate.begin(h.request());
    expect(refused).toMatchObject({ state: 'cancelled', utteranceId: null });
    expect(h.session.gate.pending()).toBeNull();
    expect(h.calls.filter((call) => call.step === 'confirmationEnded')).toEqual([
      { step: 'confirmationEnded', confirmation: refused, reason: 'callEnded' },
    ]);
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual([]);
    expect(h.types()).toEqual(['end']);
    expect(h.scheduler.pendingCount()).toBe(0);
  });

  it('[T06] a begin from the flow while the call is ending is refused and reported once', () => {
    const h = harness();
    openConfirmation(h);
    h.behaviour.confirmationEnded = (confirmation, reason, session) => {
      // The flow tries to read the request back again: it is refused.
      if (reason === 'callEnded' && confirmation.state === 'cancelled') {
        h.behaviour.confirmationEnded = undefined;
        session.gate.begin(h.request());
      }
    };
    h.session.end();
    const ended = h.calls.filter((call) => call.step === 'confirmationEnded');
    expect(ended.map((call) => (call as { reason: string }).reason)).toEqual([
      'callEnded',
      'callEnded',
    ]);
    expect(h.session.gate.pending()).toBeNull();
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual([READBACK]);
    expect(h.types()).toEqual(['text', 'end']);
  });

  it('[T06] after the call is over, a begin opens nothing, schedules nothing and tells the flow nothing', () => {
    const h = harness();
    const late: string[] = [];
    h.behaviour.ended = (_source, session) => {
      late.push(session.gate.begin(h.request()).state);
    };
    h.session.onClosed('socket');
    expect(late).toEqual(['cancelled']);
    const callsBefore = h.calls.length;
    const refused = h.session.gate.begin(h.request());
    expect(refused.state).toBe('cancelled');
    expect(h.session.gate.pending()).toBeNull();
    expect(h.calls).toHaveLength(callsBefore);
    expect(h.steps().filter((step) => step === 'confirmationEnded')).toEqual([]);
    expect(h.scheduler.pendingCount()).toBe(0);
    h.scheduler.advanceBy(60_000);
    expect(h.port.sent).toEqual([]);
  });

  it('[F05] the flow sees only the gate contract, not the end-of-call control', () => {
    const h = harness();
    expect(Object.keys(h.session.gate).sort()).toEqual([
      'begin',
      'end',
      'interrupted',
      'key',
      'pending',
    ]);
  });
});

describe('[F05] call session: order and robustness', () => {
  it('[F05] the flow is called one call at a time, even when it calls back into the session', () => {
    const h = harness();
    openConfirmation(h);
    h.behaviour.speech = (_turn, session) => {
      session.gate.begin(h.request());
      session.speech.say({ priority: 'answer', render: () => 'reading it back' });
      session.setPaused(true);
      session.end();
    };
    h.speak('remove the bread');
    expect(h.maxDepth()).toBe(1);
    expect(h.steps()).toEqual(['started', 'speech', 'confirmationEnded', 'confirmationEnded']);
    expect(h.calls.slice(2).map((call) => (call as { reason: string }).reason)).toEqual([
      'replaced',
      'paused',
    ]);
  });

  it('[F05] a flow that throws is logged without values and the call goes on', () => {
    const h = harness();
    h.behaviour.key = () => {
      throw new Error('could not handle key 48151 for transcript');
    };
    expect(() => h.press('5')).not.toThrow();
    h.behaviour.key = undefined;
    h.press('3');
    expect(keysToFlow(h)).toEqual(['5', '3']);
    const failures = h.capture.records().filter((record) => record.event === 'flowFailed');
    expect(failures).toEqual([expect.objectContaining({ flowStep: 'key', call: 'callhandle' })]);
    expect(h.capture.textWithoutOwnedNumbers()).not.toContain('transcript');
  });

  it('[F05] no inbound message can make onMessage throw', () => {
    const h = harness();
    const odd: unknown[] = [
      null,
      undefined,
      7,
      {},
      { type: 'weird' },
      { type: 'dtmf' },
      { type: 'dtmf', digit: '12' },
      { type: 'prompt', text: 42, final: true },
      { type: 'prompt', text: 'no final flag' },
    ];
    for (const message of odd) {
      expect(() => h.session.onMessage(message as RelayCallMessage)).not.toThrow();
    }
    expect(h.steps()).toEqual(['started']);
    h.press('3');
    expect(keysToFlow(h)).toEqual(['3']);
  });

  it('[F05] a tracker that throws on a message is logged and the message still goes on', () => {
    const inner = createFailClosedPlaybackTracker();
    const failing: PlaybackTracker = {
      variant: inner.variant,
      utteranceSent: (utterance) => inner.utteranceSent(utterance),
      observe: () => {
        throw new Error('tracker failed on 48151');
      },
      answer: (id) => inner.answer(id),
      onChange: (listener) => inner.onChange(listener),
      observedShapes: () => inner.observedShapes(),
    };
    const h = harness({ tracker: failing });
    expect(() => h.press('3')).not.toThrow();
    expect(keysToFlow(h)).toEqual(['3']);
    const failures = h.capture.records().filter((r) => r.event === 'playbackTrackerFailed');
    expect(failures).toHaveLength(1);
    expect(joinSeparatedDigits(h.capture.textWithoutOwnedNumbers())).not.toMatch(/\p{Nd}{4,}/u);
  });

  it('[T12] pausing before start sends nothing until start, then sets the interruption mode', () => {
    const h = harness({ start: false });
    h.session.setPaused(true);
    expect(h.port.sent).toEqual([]);
    h.session.start();
    expect(h.port.sent).toEqual([{ type: 'config', session: { interruptible: 'dtmf' } }]);
  });
});

describe('[T15] call session: identifiers', () => {
  it('[T15] utterance and confirmation ids are short and hold no digit', () => {
    const h = harness();
    const ids: string[] = [];
    for (let count = 0; count < 40; count += 1) {
      ids.push(h.session.speech.say({ priority: 'answer', render: () => 'a line' }));
      ids.push(h.session.gate.begin(h.request()).id);
    }
    h.scheduler.advanceBy(0);
    for (const id of ids) {
      expect(id).toMatch(/^[a-z]{2,6}$/);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });
});

interface LoggedCall {
  readonly h: Harness;
  /** Texts that must not appear in the log in any form. */
  readonly secrets: readonly string[];
}

/** Drives keys, a code, digit-bearing prompts, readbacks and errors through one whole call. */
function driveDigitHeavyCall(tracker: TrackerName): LoggedCall {
  const h = harness({ start: false, tracker });
  const code = '481516';
  const spoken = [
    'Your basket has 12 lines worth 2350 rupees.',
    'Your code 4 8 1 5 1 6 was accepted.',
    'The total is 1140 rupees.',
  ];
  const readback = 'Change 2 packets to 1 at 4815 rupees? Press 1 after the prompt.';
  const transcripts = ['my loyalty code is 73912', 'my loyalty code is 73 912 and my pin is 4815'];
  let collected = '';

  h.behaviour.started = (session) => {
    session.speech.say({ priority: 'answer', render: () => spoken[0]! });
    session.input.collect({ mode: 'codeDigits', length: code.length, idleClearMs: 10_000 });
  };
  h.behaviour.digitsCollected = (entry, session) => {
    collected = entry.digits;
    session.input.setMode('conversation');
    session.speech.say({ priority: 'answer', render: () => spoken[1]! });
  };
  h.behaviour.speech = (_turn, session) => {
    session.gate.begin(h.request({ readback: () => readback }));
  };
  h.behaviour.consented = (_confirmation, session) => {
    session.speech.say({ priority: 'outcome', render: () => spoken[2]! });
    throw new Error(`failed after consent for ${code} and 48151`);
  };
  h.session.start();

  h.press(code.slice(0, 3));
  h.scheduler.advanceBy(1_000);
  h.press(code.slice(3));
  expect(collected).toBe(code);
  h.speak(transcripts[0]!, false);
  h.speak(transcripts[1]!);
  if (tracker === 'scripted') h.finishReadback();
  else h.scheduler.advanceBy(0);
  h.press('1');
  h.scheduler.advanceBy(GUARD_MS);
  h.press('1');
  h.scheduler.advanceBy(0);
  h.deliver({ type: 'info', name: 'tokensPlayed', value: readback });
  h.deliver({ type: 'agent4815', value: '314 159' });
  h.deliver({
    type: 'interrupt',
    utteranceUntilInterrupt: readback,
    durationUntilInterruptMs: 4815,
  });
  // An ordinary answer is the last thing sent before the errors, so it is queued again.
  h.session.speech.say({ priority: 'answer', render: () => spoken[0]! });
  h.scheduler.advanceBy(0);
  for (let count = 0; count < 3; count += 1) {
    h.deliver({ type: 'error', description: `bad token ${code}` });
  }
  h.session.setPaused(true);
  h.speak('my receipt says 2718 28');
  h.session.setPaused(false);
  h.session.end();
  h.scheduler.advanceBy(QUIET_MS);
  h.session.onClosed('socket');

  return { h, secrets: [...spoken, readback, ...transcripts, code, h.callSid, 'my receipt'] };
}

/** Checks the log of a call with the oracle and for each secret; returns the events logged. */
function expectCleanLog({ h, secrets }: LoggedCall): Set<unknown> {
  const text = h.capture.textWithoutOwnedNumbers();
  expect(joinSeparatedDigits(text)).not.toMatch(/\p{Nd}{4,}/u);
  for (const secret of secrets) expect(text).not.toContain(secret);
  expect(h.capture.records().every((record) => record.call === 'callhandle')).toBe(true);
  return new Set(h.capture.records().map((record) => record.event));
}

const SESSION_EVENTS = [
  'relayError',
  'speechQueuedAgain',
  'feedLossNotice',
  'speechInterpretation',
  'callEndRequested',
  'callEndSent',
  'callSessionEnded',
];

describe('[T15] call session: what reaches the log', () => {
  it('[T15] keys, transcripts, spoken text and readbacks with digits never reach a log line', () => {
    const call = driveDigitHeavyCall('scripted');
    expect(call.h.calls.filter((entry) => entry.step === 'consented')).toHaveLength(1);
    const events = expectCleanLog(call);
    for (const event of [...SESSION_EVENTS, 'consentGiven', 'flowFailed']) {
      expect(events).toContain(event);
    }
  });

  it('[T15] the same call with the fail-closed tracker leaves no digits in the log', () => {
    const call = driveDigitHeavyCall('fail-closed');
    expect(call.h.tokens()).toContain(UNCERTAIN);
    expect(call.h.steps()).not.toContain('consented');
    const events = expectCleanLog(call);
    for (const event of SESSION_EVENTS) expect(events).toContain(event);
  });

  it('[T15] the same call with the event-observing tracker logs event shapes by name only', () => {
    const call = driveDigitHeavyCall('event');
    expect(call.h.tokens()).toContain(UNCERTAIN);
    expect(call.h.steps()).not.toContain('consented');
    const events = expectCleanLog(call);
    for (const event of [...SESSION_EVENTS, 'playbackEventShape']) {
      expect(events).toContain(event);
    }
    expect(call.h.capture.textWithoutOwnedNumbers()).not.toContain('agent');
  });
});

describe('[T06] call session: telling the flow what the gate did with a key', () => {
  const reports = (h: Harness): string[] =>
    h.calls.flatMap((call) => (call.step === 'gateKey' ? [call.result] : []));

  const lastReport = (h: Harness): Extract<FlowCall, { step: 'gateKey' }> => {
    const report = h.calls.findLast((call) => call.step === 'gateKey');
    if (report === undefined) throw new Error('no key was reported');
    return report;
  };

  it('[T06] a flow without a key report is never told, and its keys are consumed as before', () => {
    const h = harness();
    openConfirmation(h);
    h.press('1273#0');
    expect(h.steps()).toEqual(['started']);
    expect(h.session.gate.pending()?.state).toBe('reading');
  });

  it('[T06] an early 1 is reported as discarded with the readback in flight, and consents nothing', () => {
    const h = harness({ reportKeys: true });
    const opened = openConfirmation(h);
    h.press('1');
    expect(reports(h)).toEqual(['discarded']);
    expect(lastReport(h).pending).toEqual(
      expect.objectContaining({ id: opened.id, state: 'reading', utteranceId: opened.utteranceId }),
    );
    expect(opened.utteranceId).not.toBeNull();
    expect(h.steps()).not.toContain('consented');
    expect(keysToFlow(h)).toEqual([]);
    // The early key never counts later: only a fresh 1 after the finish and the guard consents.
    h.finishReadback();
    h.scheduler.advanceBy(GUARD_MS);
    expect(h.steps()).not.toContain('consented');
    h.press('1');
    expect(h.steps().filter((step) => step === 'consented')).toHaveLength(1);
  });

  it('[T06] a 1 inside the guard window is reported as discarded', () => {
    const h = harness({ reportKeys: true });
    openConfirmation(h);
    h.finishReadback();
    h.scheduler.advanceBy(GUARD_MS - 1);
    h.press('1');
    expect(reports(h)).toEqual(['discarded']);
    expect(lastReport(h).pending?.utteranceId).not.toBeNull();
    expect(h.steps()).not.toContain('consented');
  });

  it('[T06] a key after an interruption is reported as discarded with no readback in flight', () => {
    const h = harness({ reportKeys: true });
    openConfirmation(h);
    h.speak('wait', false);
    h.press('1');
    expect(reports(h)).toEqual(['discarded']);
    expect(lastReport(h).pending).toEqual(
      expect.objectContaining({ state: 'reading', utteranceId: null, interruptions: 1 }),
    );
    expect(h.steps()).not.toContain('consented');
  });

  it('[T06] the one consent is reported after the flow heard of it, with nothing pending', () => {
    const h = harness({ reportKeys: true });
    armedConfirmation(h);
    h.press('1');
    expect(h.steps()).toEqual(['started', 'consented', 'gateKey']);
    expect(lastReport(h)).toEqual({ step: 'gateKey', result: 'consented', pending: null });
    // A second 1 finds nothing pending: it is an ordinary key, not a second consent.
    h.press('1');
    expect(h.steps()).toEqual(['started', 'consented', 'gateKey', 'key']);
  });

  it('[T06] cancel, repeat and an ignored key are reported; star and a key with nothing pending are not', () => {
    const h = harness({ reportKeys: true });
    h.press('5');
    armedConfirmation(h);
    h.press('*');
    h.press('5');
    h.press('7');
    expect(reports(h)).toEqual(['ignored', 'repeating']);
    expect(lastReport(h).pending?.state).toBe('reading');
    h.finishReadback();
    h.scheduler.advanceBy(GUARD_MS);
    h.press('2');
    expect(reports(h)).toEqual(['ignored', 'repeating', 'cancelled']);
    expect(lastReport(h).pending).toBeNull();
    expect(h.steps()).toEqual([
      'started',
      'key',
      'key',
      'gateKey',
      'gateKey',
      'confirmationEnded',
      'gateKey',
    ]);
    expect(keysToFlow(h)).toEqual(['5', '*']);
  });

  it('[T06] with the fail-closed tracker every key is reported as reprompted and none consents', () => {
    const h = harness({ reportKeys: true, tracker: 'fail-closed' });
    openConfirmation(h);
    h.press('1');
    h.scheduler.advanceBy(0);
    h.press('1');
    expect(reports(h)).toEqual(['reprompted', 'reprompted']);
    expect(h.steps()).not.toContain('consented');
    expect(h.session.gate.pending()?.state).toBe('reading');
  });

  it('[T06] a report is never consent: a flow that offers the key to the gate again sends nothing', () => {
    const h = harness({ reportKeys: true });
    h.behaviour.gateKey = (_result, _pending, session) => {
      session.gate.key('1');
    };
    openConfirmation(h);
    h.press('1');
    expect(h.steps()).not.toContain('consented');
    expect(h.session.gate.pending()?.state).toBe('reading');
  });

  it('[T06] a key report that throws is logged and the call goes on', () => {
    const h = harness({ reportKeys: true });
    h.behaviour.gateKey = () => {
      throw new Error('flow failure');
    };
    openConfirmation(h);
    h.press('1');
    const failed = h.capture.records().filter((record) => record.event === 'flowFailed');
    expect(failed).toEqual([expect.objectContaining({ flowStep: 'gateKey' })]);
    h.finishReadback();
    h.scheduler.advanceBy(GUARD_MS);
    h.press('1');
    expect(h.steps().filter((step) => step === 'consented')).toHaveLength(1);
  });

  it('[T15] a key report carries no key into the flow call, and the session logs none', () => {
    const h = harness({ reportKeys: true });
    openConfirmation(h);
    h.press('8');
    const report = lastReport(h);
    expect(report.result).toBe('discarded');
    expect(Object.keys(report).sort()).toEqual(['pending', 'result', 'step']);
    expect(joinSeparatedDigits(h.capture.textWithoutOwnedNumbers())).not.toMatch(/\p{Nd}{4,}/u);
    expect(h.capture.records().some((record) => record.event === 'gateKey')).toBe(false);
  });
});
