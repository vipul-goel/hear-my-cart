import { INTENT_FAILURES, CallHandleSchema, CallSidSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeIntentProvider, type FakeIntentProvider } from '../../../ai/index.js';
import { loadConfig, type AppConfig } from '../../../config/index.js';
import {
  createLineCapture,
  createLogger,
  joinSeparatedDigits,
  type LineCapture,
} from '../../../logging/index.js';
import {
  createCallSession,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
  type CallFlow,
  type CallSession,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
} from '../../session/index.js';
import {
  fullFlowUnavailable,
  probeConsentReadback,
  probeConsentResult,
  probeGoodbye,
  probeGreeting,
  probeNotUnderstood,
  probeUnderstood,
  sessionPrompts,
} from '../../templates/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage, RelaySocketPort } from '../../twilio/types.js';
import { createCallFlow } from './index.js';
import { PROBE_DRAFT_LIFE_MS } from './flow.js';

/*
 * The probe flow and the unavailable flow on the real call session, with a fake port, the fake
 * scheduler, the scripted or the fail-closed playback tracker and the scriptable fake intent
 * provider. Time moves only through the scheduler; the async advance lets a model answer settle.
 */

const QUESTION = 'what is the total';
const TOTAL_LINE = 'The sample bill total is one thousand one hundred forty rupees.';
const READBACK = probeConsentReadback();
const UNCERTAIN = sessionPrompts.consentUncertain();
const CONSENT_LOG = 'consent was given';

interface FakePort extends RelaySocketPort {
  readonly sent: OutboundRelayMessage[];
}

function fakePort(): FakePort {
  const sent: OutboundRelayMessage[] = [];
  let open = true;
  return {
    sent,
    get open() {
      return open;
    },
    send(message) {
      if (!open) return false;
      sent.push(message);
      return true;
    },
    close() {
      open = false;
    },
  };
}

function configFor(source: Record<string, string>): AppConfig {
  const loaded = loadConfig(source, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('expected a configuration');
  return loaded.config;
}

interface Harness {
  readonly session: CallSession;
  readonly flow: CallFlow;
  readonly scheduler: FakeScheduler;
  readonly port: FakePort;
  readonly tracker: PlaybackTracker;
  readonly intents: FakeIntentProvider;
  readonly capture: LineCapture;
  readonly config: AppConfig;
  /** Every spoken utterance, in order. */
  spoken(): string[];
  /** How many times a line was spoken. */
  count(line: string): number;
  types(): string[];
  /** Hands a wire message to the session as the socket would. */
  deliver(wire: Record<string, unknown>): void;
  press(keys: string): void;
  speak(text: string, final?: boolean): void;
  interrupt(): void;
  /** Lets due timers and pending model answers run, then moves time on by `ms`. */
  settle(ms?: number): Promise<void>;
  /** How many consents were logged. */
  consents(): number;
}

function harness(
  options: {
    readonly tracker?: 'scripted' | 'fail-closed';
    readonly env?: Record<string, string>;
  } = {},
): Harness {
  const scheduler = createFakeScheduler(1_000_000);
  const port = fakePort();
  const capture = createLineCapture();
  const handle = CallHandleSchema.parse('probecall');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const config = configFor(options.env ?? { VOICE_FLOW: 'probe' });
  const tracker =
    options.tracker === 'fail-closed'
      ? createFailClosedPlaybackTracker()
      : createScriptedPlaybackTracker();
  const intents = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger,
    timeoutMs: config.timing.modelTimeoutMs,
  });
  const flow = createCallFlow({
    call: handle,
    config,
    logger,
    clock: scheduler,
    scheduler,
    intents,
  });
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'c'.repeat(32)) },
    port,
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: config.timing,
    tracker,
    flow,
  });

  const deliver = (wire: Record<string, unknown>): void => {
    const message = relayMessages.parseInbound(JSON.stringify(wire));
    if (message.type === 'setup') throw new Error('not a call message');
    session.onMessage(message);
  };
  const spoken = (): string[] =>
    port.sent.flatMap((message) => (message.type === 'text' ? [message.token] : []));

  const h: Harness = {
    session,
    flow,
    scheduler,
    port,
    tracker,
    intents,
    capture,
    config,
    spoken,
    count: (line) => spoken().filter((text) => text === line).length,
    types: () => port.sent.map((message) => message.type),
    deliver,
    press(keys) {
      for (const digit of keys) deliver({ type: 'dtmf', digit });
    },
    speak(text, final = true) {
      deliver({ type: 'prompt', voicePrompt: text, last: final });
    },
    interrupt() {
      deliver({ type: 'interrupt' });
    },
    async settle(ms = 0) {
      await scheduler.advanceByAsync(0);
      if (ms > 0) await scheduler.advanceByAsync(ms);
    },
    consents: () => capture.records().filter((record) => record.msg === CONSENT_LOG).length,
  };
  session.start();
  return h;
}

function scripted(h: Harness): ScriptedPlaybackTracker {
  if (h.tracker.variant !== 'scripted') throw new Error('expected the scripted tracker');
  return h.tracker as ScriptedPlaybackTracker;
}

/** Declares that the readback sent most recently finished playing. */
function finishReadback(h: Harness): void {
  const tracker = scripted(h);
  const readback = tracker
    .sent()
    .filter((utterance) => utterance.text === READBACK)
    .at(-1);
  if (readback === undefined) throw new Error('no readback was sent');
  tracker.finish(readback.id);
}

/** Starts the call, asks the question and lets the total and the readback be sent. */
async function toKeypadTest(h: Harness): Promise<void> {
  await h.settle();
  h.speak(QUESTION);
  await h.settle();
  expect(h.spoken().at(-1)).toBe(READBACK);
}

/** As `toKeypadTest`, then lets the readback finish and the guard window pass. */
async function toArmed(h: Harness): Promise<void> {
  await toKeypadTest(h);
  finishReadback(h);
  await h.settle(h.config.timing.consentGuardMs);
  expect(h.session.gate.pending()?.state).toBe('armed');
}

/* ------------------------------------------------------------------------------------------ *
 * The probe flow
 * ------------------------------------------------------------------------------------------ */

describe('[F10] the probe flow', () => {
  it('[F10] greets the caller in conversation mode', async () => {
    const h = harness();
    await h.settle();
    expect(h.spoken()).toEqual([probeGreeting()]);
    expect(h.session.input.mode()).toBe('conversation');
    expect(h.intents.calls).toBe(0);
  });

  it('[F10] uses the session prompts unchanged', () => {
    const h = harness();
    expect(h.flow.prompts).toBe(sessionPrompts);
  });

  it('[F10] answers one question through the model, then says the total and starts the keypad test', async () => {
    const h = harness();
    h.intents.script(QUESTION, { kind: 'intent', intent: { kind: 'query', field: 'total' } });
    await h.settle();
    h.speak(QUESTION);
    await h.settle();
    expect(h.spoken()).toEqual([probeGreeting(), probeUnderstood('query'), TOTAL_LINE, READBACK]);
    expect(h.intents.calls).toBe(1);
    expect(h.session.input.mode()).toBe('menu');
    expect(h.session.gate.pending()?.state).toBe('reading');
  });

  it.each(INTENT_FAILURES)(
    '[F10] says the not-understood line for a %s failure, then the total',
    async (failure) => {
      const h = harness();
      h.intents.script(QUESTION, { kind: 'failure', failure });
      await h.settle();
      h.speak(QUESTION);
      await h.settle();
      expect(h.spoken()).toEqual([
        probeGreeting(),
        probeNotUnderstood(failure),
        TOTAL_LINE,
        READBACK,
      ]);
    },
  );

  it('[F10] says the timeout line when the model does not answer in time', async () => {
    const h = harness();
    h.intents.script(QUESTION, {
      kind: 'intent',
      intent: { kind: 'help' },
      delayMs: h.config.timing.modelTimeoutMs * 2,
    });
    await h.settle();
    h.speak(QUESTION);
    await h.settle(h.config.timing.modelTimeoutMs);
    expect(h.spoken()).toContain(probeNotUnderstood('timeout'));
    expect(h.spoken()).not.toContain(probeUnderstood('help'));
  });

  it('[F10] a key in the question stage skips the question', async () => {
    const h = harness();
    await h.settle();
    h.press('5');
    await h.settle();
    expect(h.spoken()).toEqual([probeGreeting(), TOTAL_LINE, READBACK]);
    expect(h.intents.calls).toBe(0);
    expect(h.session.gate.pending()?.state).toBe('reading');
  });

  it('[F10] a model answer for a turn a key invalidated is never spoken', async () => {
    const h = harness();
    h.intents.script(QUESTION, {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 1_000,
    });
    await h.settle();
    h.speak(QUESTION);
    await h.settle();
    h.press('9');
    await h.settle(2_000);
    expect(h.spoken()).toEqual([probeGreeting(), TOTAL_LINE, READBACK]);
    expect(h.spoken()).not.toContain(probeUnderstood('query'));
    expect(h.spoken()).not.toContain(probeNotUnderstood('unavailable'));
    expect(h.intents.calls).toBe(1);
  });

  it('[F10] an answer for an interrupted turn is dropped and the next question is asked', async () => {
    const h = harness();
    h.intents.script(
      QUESTION,
      { kind: 'intent', intent: { kind: 'query', field: 'total' }, delayMs: 1_000 },
      { kind: 'intent', intent: { kind: 'help' } },
    );
    await h.settle();
    h.speak(QUESTION);
    await h.settle();
    h.interrupt();
    await h.settle(2_000);
    expect(h.spoken()).toEqual([probeGreeting()]);

    h.speak(QUESTION);
    await h.settle();
    expect(h.spoken()).toEqual([probeGreeting(), probeUnderstood('help'), TOTAL_LINE, READBACK]);
    expect(h.intents.calls).toBe(2);
  });

  it('[F10] a later question replaces one still waiting for the model', async () => {
    const h = harness();
    h.intents.script(QUESTION, {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 1_000,
    });
    h.intents.script('help me', { kind: 'intent', intent: { kind: 'help' }, delayMs: 10 });
    await h.settle();
    h.speak(QUESTION);
    await h.settle();
    h.speak('help me');
    await h.settle(2_000);
    expect(h.spoken()).toEqual([probeGreeting(), probeUnderstood('help'), TOTAL_LINE, READBACK]);
  });

  it('[F10] the model is never called after the question stage', async () => {
    const h = harness();
    await toKeypadTest(h);
    expect(h.intents.calls).toBe(1);
    for (const text of ['what is the price of rice', 'remove the coffee', 'help']) {
      h.speak(text);
      await h.settle();
    }
    h.press('1');
    await h.settle(PROBE_DRAFT_LIFE_MS);
    expect(h.intents.calls).toBe(1);
    expect(h.spoken().filter((text) => text.startsWith('I understood'))).toHaveLength(1);
  });

  it('[F10] a partial prompt in the question stage does not reach the model', async () => {
    const h = harness();
    await h.settle();
    h.speak('what is', false);
    await h.settle();
    expect(h.intents.calls).toBe(0);
    expect(h.spoken()).toEqual([probeGreeting()]);
  });

  it('[F10] sends only text and the end of the call', async () => {
    const h = harness();
    await toArmed(h);
    h.press('1');
    await h.settle();
    expect(new Set(h.types())).toEqual(new Set(['text', 'end']));
    expect(h.types().at(-1)).toBe('end');
  });

  it('[F10] logs the event shapes the tracker recorded when the call ends', async () => {
    const h = harness({ tracker: 'fail-closed' });
    await h.settle();
    h.deliver({ type: 'info', name: 'speakerEvent', value: { speaking: true } });
    h.deliver({ type: 'tokensPlayed', played: 'x' });
    await h.settle();
    h.session.onClosed('socket');
    await h.settle();
    const shapes = h.capture
      .records()
      .filter((record) => record.msg === 'probe event shape')
      .map((record) => ({ reportedType: record.reportedType, fieldNames: record.fieldNames }));
    expect(shapes).toEqual([
      { reportedType: null, fieldNames: ['name', 'value'] },
      { reportedType: 'tokensPlayed', fieldNames: ['played', 'type'] },
    ]);
  });

  it('[F10] the log of a call holds no key, transcript, spoken text or run of four digits', async () => {
    const h = harness();
    h.intents.script('my number is four eight one five', {
      kind: 'intent',
      intent: { kind: 'unsupported' },
    });
    await h.settle();
    h.speak('my number is four eight one five');
    await h.settle();
    h.press('4815*');
    finishReadback(h);
    await h.settle(h.config.timing.consentGuardMs);
    h.press('9');
    h.press('1');
    await h.settle();
    h.session.onClosed('socket');
    await h.settle();

    const text = h.capture.lines.join('');
    for (const secret of ['four eight', 'keypad test', 'rupees', 'Goodbye', 'cccccccc']) {
      expect(text).not.toContain(secret);
    }
    expect(joinSeparatedDigits(h.capture.textWithoutOwnedNumbers())).not.toMatch(/\d{4,}/);
    const events = h.capture.records().map((record) => record.event);
    expect(events).toContain('probeStage');
    expect(events).toContain('probeModelOutcome');
    expect(events).toContain('probeGateKey');
    expect(events).toContain('probeKey');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The keypad test
 * ------------------------------------------------------------------------------------------ */

describe('[T06] the probe keypad test', () => {
  it('[T06] an early 1 before the readback finished gives the early line and no consent', async () => {
    const h = harness();
    await toKeypadTest(h);
    h.press('1');
    await h.settle(h.config.timing.coalesceMs);
    expect(h.spoken().at(-1)).toBe(probeConsentResult('early'));
    expect(h.consents()).toBe(0);
    expect(h.session.gate.pending()?.state).toBe('reading');
    expect(h.count(probeConsentResult('fresh'))).toBe(0);
  });

  it('[T06] an early 1 inside the guard window gives the early line and no consent', async () => {
    const h = harness();
    await toKeypadTest(h);
    finishReadback(h);
    await h.settle(h.config.timing.consentGuardMs - 1);
    h.press('1');
    await h.settle(h.config.timing.coalesceMs);
    expect(h.spoken().at(-1)).toBe(probeConsentResult('early'));
    expect(h.consents()).toBe(0);
  });

  it('[T06] a burst of early keys gives one early line', async () => {
    const h = harness();
    await toKeypadTest(h);
    h.press('1111');
    await h.settle(h.config.timing.coalesceMs);
    expect(h.count(probeConsentResult('early'))).toBe(1);
    expect(h.consents()).toBe(0);
  });

  it('[T06] a 1 after speech interrupted the readback gives the interrupted line, and the readback is read again after the quiet window', async () => {
    const h = harness();
    await toKeypadTest(h);
    h.speak('wait a moment');
    h.press('1');
    await h.settle(h.config.timing.coalesceMs);
    expect(h.spoken().at(-1)).toBe(probeConsentResult('interrupted'));
    expect(h.count(READBACK)).toBe(1);
    expect(h.consents()).toBe(0);
    await h.settle(h.config.timing.alertQuietMs);
    expect(h.spoken().at(-1)).toBe(READBACK);
    expect(h.count(READBACK)).toBe(2);
    expect(h.intents.calls).toBe(1);
  });

  it('[T06] a 1 after an interrupt message gives the interrupted line and no consent', async () => {
    const h = harness();
    await toKeypadTest(h);
    h.interrupt();
    h.press('1');
    await h.settle(h.config.timing.coalesceMs);
    expect(h.spoken().at(-1)).toBe(probeConsentResult('interrupted'));
    expect(h.consents()).toBe(0);
  });

  it('[T06] a fresh 1 after the readback finished and the guard passed gives the fresh line once, then goodbye and the end', async () => {
    const h = harness();
    await toArmed(h);
    h.press('1');
    await h.settle();
    expect(h.count(probeConsentResult('fresh'))).toBe(1);
    expect(h.consents()).toBe(1);
    expect(h.spoken().slice(-2)).toEqual([probeConsentResult('fresh'), probeGoodbye()]);
    expect(h.types().at(-1)).toBe('end');
  });

  it('[T06] a second 1 gives nothing more', async () => {
    const h = harness();
    await toArmed(h);
    h.press('11');
    await h.settle();
    h.press('1');
    await h.settle(PROBE_DRAFT_LIFE_MS);
    expect(h.count(probeConsentResult('fresh'))).toBe(1);
    expect(h.count(probeGoodbye())).toBe(1);
    expect(h.consents()).toBe(1);
    expect(h.types().filter((type) => type === 'end')).toHaveLength(1);
  });

  it('[T06] star, hash and other digits do nothing while the keypad test is armed', async () => {
    const h = harness();
    await toArmed(h);
    const before = h.spoken().length;
    h.press('*#0');
    await h.settle(h.config.timing.coalesceMs);
    expect(h.spoken()).toHaveLength(before);
    expect(h.session.gate.pending()?.state).toBe('armed');
    expect(h.session.paused()).toBe(false);
    expect(h.consents()).toBe(0);
  });

  it('[T06] 2 gives the cancelled line, then goodbye and the end', async () => {
    const h = harness();
    await toArmed(h);
    h.press('2');
    await h.settle();
    expect(h.spoken().slice(-2)).toEqual([probeConsentResult('cancelled'), probeGoodbye()]);
    expect(h.types().at(-1)).toBe('end');
    expect(h.consents()).toBe(0);
  });

  it('[T06] 45 seconds give the expired line, then goodbye and the end', async () => {
    const h = harness();
    await toKeypadTest(h);
    await h.settle(PROBE_DRAFT_LIFE_MS - 1);
    expect(h.count(probeConsentResult('expired'))).toBe(0);
    await h.settle(1);
    expect(h.spoken().slice(-2)).toEqual([probeConsentResult('expired'), probeGoodbye()]);
    expect(h.types().at(-1)).toBe('end');
    expect(h.consents()).toBe(0);
  });

  it('[T06] 7 reads the readback again and only a 1 after that one finished counts', async () => {
    const h = harness();
    await toArmed(h);
    h.press('7');
    await h.settle();
    expect(h.count(READBACK)).toBe(2);
    h.press('1');
    await h.settle(h.config.timing.coalesceMs);
    expect(h.spoken().at(-1)).toBe(probeConsentResult('early'));
    expect(h.consents()).toBe(0);

    finishReadback(h);
    await h.settle(h.config.timing.consentGuardMs);
    h.press('1');
    await h.settle();
    expect(h.count(probeConsentResult('fresh'))).toBe(1);
    expect(h.consents()).toBe(1);
  });

  it('[T06] spoken yes, send it and press one never consent', async () => {
    const h = harness();
    await toKeypadTest(h);
    for (const text of ['yes', 'send it', 'press one']) h.speak(text);
    await h.settle(h.config.timing.alertQuietMs);
    finishReadback(h);
    await h.settle(h.config.timing.consentGuardMs);
    expect(h.session.gate.pending()?.state).toBe('armed');
    for (const text of ['yes', 'send it', 'press one']) h.speak(text);
    await h.settle(PROBE_DRAFT_LIFE_MS - 10_000);
    expect(h.consents()).toBe(0);
    expect(h.count(probeConsentResult('fresh'))).toBe(0);
    expect(h.session.gate.pending()?.state).toBe('armed');
    expect(h.intents.calls).toBe(1);
  });

  it('[T06] with the fail-closed tracker no keys or speech give the fresh line, and each key gets the uncertain line', async () => {
    const h = harness({ tracker: 'fail-closed' });
    await toKeypadTest(h);
    let uncertain = 0;
    const steps: readonly (string | { readonly say: string })[] = [
      '1',
      { say: 'yes' },
      '1',
      '2',
      { say: 'send it' },
      '7',
      '1',
      '#',
    ];
    for (const step of steps) {
      if (typeof step === 'string') {
        h.press(step);
        await h.settle();
        uncertain += 1;
        expect(h.count(UNCERTAIN)).toBe(uncertain);
        expect(h.spoken().slice(-2)).toEqual([UNCERTAIN, READBACK]);
      } else {
        h.speak(step.say);
        await h.settle(h.config.timing.alertQuietMs);
        expect(h.spoken().at(-1)).toBe(READBACK);
      }
    }
    expect(h.consents()).toBe(0);
    expect(h.count(probeConsentResult('fresh'))).toBe(0);
    expect(h.count(probeConsentResult('uncertain'))).toBe(0);

    await h.settle(PROBE_DRAFT_LIFE_MS);
    expect(h.spoken().slice(-2)).toEqual([probeConsentResult('expired'), probeGoodbye()]);
    expect(h.types().at(-1)).toBe('end');
    expect(h.count(probeConsentResult('fresh'))).toBe(0);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The unavailable flow
 * ------------------------------------------------------------------------------------------ */

describe('[F10] the flow when the full conversation is configured', () => {
  it.each([
    ['unset', {}],
    ['full', { VOICE_FLOW: 'full' }],
  ] as const)(
    '[F10] with the voice flow %s the caller hears that it is not available and the call ends',
    async (_name, env) => {
      const h = harness({ env });
      expect(h.config.voiceFlow).toBe('full');
      expect('gateKey' in h.flow).toBe(false);
      expect(h.flow.prompts).toBe(sessionPrompts);
      h.press('1');
      h.speak(QUESTION);
      await h.settle();
      h.press('12');
      h.speak('yes');
      await h.settle(PROBE_DRAFT_LIFE_MS);
      expect(h.spoken()).toEqual([fullFlowUnavailable()]);
      expect(h.types()).toEqual(['text', 'end']);
      expect(h.intents.calls).toBe(0);
      expect(h.session.gate.pending()).toBeNull();
      const confirmations = h.capture
        .records()
        .filter((record) => record.event === 'confirmationEnded' || record.msg === CONSENT_LOG);
      expect(confirmations).toEqual([]);
    },
  );
});
