import {
  INTENT_FAILURES,
  CallHandleSchema,
  CallSidSchema,
  type IntentProposal,
} from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createFakeIntentProvider,
  type FakeIntentProvider,
  type IntentProvider,
} from '../../../ai/index.js';
import { loadConfig, type AppConfig } from '../../../config/index.js';
import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  joinSeparatedDigits,
  type AppLogger,
  type LineCapture,
} from '../../../logging/index.js';
import {
  REPLAY_HOLD_LIMIT_MS,
  createCallSession,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
  type CallFlow,
  type CallSession,
  type FlowSession,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
} from '../../session/index.js';
import { CALLER_ON } from '../../session/playback/test-support.js';
import {
  fullFlowUnavailable,
  probeConsentReadback,
  probeConsentResult,
  probeGoodbye,
  probeGreeting,
  probeNotUnderstood,
  probePaused,
  probeResumed,
  probeUnderstood,
  sessionPrompts,
} from '../../templates/index.js';
import { probeAskAgain } from '../../templates/probe.js';
import { oneMoment } from '../../templates/waiting.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage, RelaySocketPort } from '../../twilio/types.js';
import { WORDS_AWAITED_MS } from '../controller/wordless-sound.js';
import { createCallFlow } from './index.js';
import { PROBE_DRAFT_LIFE_MS } from './flow.js';
import { watchTimers } from './test-support.js';

/* ------------------------------------------------------------------------------------------ *
 * The strict keypad check of every log line
 * ------------------------------------------------------------------------------------------ */

/** Every line capture a harness made during the running test. */
const capturesOfThisTest: LineCapture[] = [];

/**
 * Fails when any line of the capture holds a keypad character: a digit, `*` or `#`. It reads every
 * line without the logger's own numbers and removes nothing else.
 */
function expectNoKeypadCharacter(capture: LineCapture): void {
  expect(capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
}

/** Checks, then forgets, every capture the running test made. */
function checkCapturesOfThisTest(): void {
  for (const capture of capturesOfThisTest.splice(0)) expectNoKeypadCharacter(capture);
}

afterEach(() => {
  checkCapturesOfThisTest();
});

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
const PAUSED = probePaused();
const RESUMED = probeResumed();
const PAUSE_CONFIG = { type: 'config', session: { interruptible: 'dtmf' } };
const RESUME_CONFIG = { type: 'config', session: { interruptible: 'any' } };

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
  /** The logger the session and the flow write to. */
  readonly logger: AppLogger;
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
  /** The delays of the timers that the flow itself has set and that are still to fire. */
  flowTimers(): number[];
}

function harness(
  options: {
    readonly tracker?: 'scripted' | 'fail-closed';
    readonly env?: Record<string, string>;
    /** Works out the questions in place of the fake provider. */
    readonly provider?: IntentProvider;
  } = {},
): Harness {
  const scheduler = createFakeScheduler(1_000_000);
  const port = fakePort();
  const capture = createLineCapture();
  capturesOfThisTest.push(capture);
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
  const timersOfFlow = watchTimers(scheduler);
  const flow = createCallFlow({
    call: handle,
    config,
    logger,
    clock: scheduler,
    scheduler: timersOfFlow,
    intents: options.provider ?? intents,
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
    logger,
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
    flowTimers: () => timersOfFlow.live(),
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

/** Every `config` message sent to the socket, in order. */
function configs(h: Harness): OutboundRelayMessage[] {
  return h.port.sent.filter((message) => message.type === 'config');
}

/** The reasons of every confirmation that ended without consent, in order. */
function endReasons(h: Harness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'confirmationEnded')
    .map((record) => record.reason);
}

/** The states of every pause line in the log, in order. */
function pauseStates(h: Harness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'probePause')
    .map((record) => record.state);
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

  it('[F10] uses the session prompts unchanged, but for the line after three interrupted readings, which names the keys of this test', () => {
    const h = harness();
    const { prompts } = h.flow;
    expect({ ...prompts, readbackStopped: sessionPrompts.readbackStopped }).toEqual(sessionPrompts);
    expect(sessionPrompts.readbackStopped('draft')).toMatch(/hash key for the keypad menu/u);
    expect(prompts.readbackStopped('draft')).toBe(
      'The message was interrupted three times, so nothing was sent. Press 7 to hear the message again, or 2 to cancel the keypad test.',
    );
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
 * A question that a sound of the caller ended
 * ------------------------------------------------------------------------------------------ */

const ASK_AGAIN = probeAskAgain();
/** A question that is still being worked out when the caller makes a sound. */
const SLOW_TOTAL = {
  kind: 'intent',
  intent: { kind: 'query', field: 'total' },
  delayMs: 1_000,
} as const;

/** The caller asks, and a sound of theirs ends the question at once. */
async function askAndCutOff(h: Harness): Promise<void> {
  h.intents.script(QUESTION, SLOW_TOTAL);
  h.speak(QUESTION);
  await h.settle();
  h.interrupt();
  await h.settle();
}

/** The call has begun, and the caller's first question has just been ended by a sound. */
async function questionCutOff(h: Harness): Promise<void> {
  await h.settle();
  await askAndCutOff(h);
  expect(h.spoken()).toEqual([probeGreeting()]);
}

interface LateProvider extends IntentProvider {
  /** What gives each question its answer, in the order they were asked. */
  readonly answers: ((proposal: IntentProposal) => void)[];
}

/** A provider that answers only when the test says so, even a question that is over by then. */
function lateProvider(): LateProvider {
  const answers: ((proposal: IntentProposal) => void)[] = [];
  return {
    provider: 'fake',
    propose: () =>
      new Promise((resolve) => {
        answers.push(resolve);
      }),
    answers,
  };
}

describe('[F10] a sound of the caller ends the question and no words follow', () => {
  it('[F10] the caller is asked to ask again, once, as the wait for words runs out and not before', async () => {
    const h = harness();
    await questionCutOff(h);
    await h.settle(WORDS_AWAITED_MS - 1);
    expect(h.spoken()).toEqual([probeGreeting()]);
    await h.settle(1);
    expect(h.spoken()).toEqual([probeGreeting(), ASK_AGAIN]);
    await h.settle(WORDS_AWAITED_MS * 10);
    expect(h.spoken()).toEqual([probeGreeting(), ASK_AGAIN]);
    expect(h.flowTimers()).toEqual([]);
    expect(h.session.gate.pending()).toBeNull();
    expect(h.session.input.mode()).toBe('conversation');
  });

  it.each([
    ['an unfinished prompt', { type: 'prompt', voicePrompt: 'what is', last: false }],
    ['the report that the caller speaks', CALLER_ON],
    ['another interrupt', { type: 'interrupt' }],
  ])('[F10] %s starts the wait again', async (_name, sign) => {
    const h = harness();
    await questionCutOff(h);
    await h.settle(WORDS_AWAITED_MS - 1);
    h.deliver(sign);
    await h.settle(WORDS_AWAITED_MS - 1);
    expect(h.spoken()).toEqual([probeGreeting()]);
    await h.settle(1);
    expect(h.spoken()).toEqual([probeGreeting(), ASK_AGAIN]);
  });

  it('[F10] words in time are answered, and the line is not said', async () => {
    const h = harness();
    await questionCutOff(h);
    h.intents.script('help me', { kind: 'intent', intent: { kind: 'help' }, delayMs: 2_000 });
    await h.settle(WORDS_AWAITED_MS - 1);
    h.speak('help me');
    await h.settle(WORDS_AWAITED_MS * 2);
    expect(h.spoken()).toEqual([
      probeGreeting(),
      oneMoment(),
      probeUnderstood('help'),
      TOTAL_LINE,
      READBACK,
    ]);
    expect(h.flowTimers()).toEqual([]);
  });

  it('[F10] a key goes on to the keypad test, and the line is not said', async () => {
    const h = harness();
    await questionCutOff(h);
    await h.settle(WORDS_AWAITED_MS - 1);
    h.press('5');
    await h.settle();
    expect(h.flowTimers()).toEqual([]);
    await h.settle(WORDS_AWAITED_MS * 2);
    expect(h.spoken()).toEqual([probeGreeting(), TOTAL_LINE, READBACK]);
  });

  it('[F10] star ends the wait for good, also when a second star resumes speech in time', async () => {
    const h = harness();
    await questionCutOff(h);
    await h.settle(WORDS_AWAITED_MS - 1);
    h.press('*');
    await h.settle();
    expect(h.flowTimers()).toEqual([]);
    h.press('*');
    await h.settle(WORDS_AWAITED_MS * 2);
    expect(h.spoken()).toEqual([probeGreeting(), PAUSED, RESUMED]);
  });

  it('[F10] the line is not said while speech is paused as the wait runs out, nor once it is resumed', async () => {
    const h = harness();
    await questionCutOff(h);
    // Paused without a key, so that nothing but the pause itself can keep the line from being said.
    h.session.setPaused(true);
    await h.settle(WORDS_AWAITED_MS);
    expect(h.spoken()).toEqual([probeGreeting()]);
    h.session.setPaused(false);
    await h.settle(WORDS_AWAITED_MS * 2);
    expect(h.spoken()).toEqual([probeGreeting()]);
  });

  it('[F10] the end of the call ends the wait', async () => {
    const h = harness();
    await questionCutOff(h);
    await h.settle(WORDS_AWAITED_MS - 1);
    h.session.onClosed('socket');
    await h.settle();
    expect(h.scheduler.pendingCount()).toBe(0);
    await h.settle(WORDS_AWAITED_MS * 2);
    expect(h.spoken()).toEqual([probeGreeting()]);
  });

  it('[F10] a key that comes just before the line is sent takes it back', async () => {
    const h = harness();
    await questionCutOff(h);
    // Due in the same millisecond: first the wait runs out, then the key comes, then speech is sent.
    h.scheduler.schedule(WORDS_AWAITED_MS, () => {
      h.press('5');
    });
    await h.settle(WORDS_AWAITED_MS);
    expect(h.spoken()).toEqual([probeGreeting(), TOTAL_LINE, READBACK]);
  });

  it('[F10] the question asked again after the line is answered as usual', async () => {
    const h = harness();
    await questionCutOff(h);
    await h.settle(WORDS_AWAITED_MS);
    h.intents.script(QUESTION, { kind: 'intent', intent: { kind: 'query', field: 'total' } });
    h.speak(QUESTION);
    await h.settle();
    const said = [probeGreeting(), ASK_AGAIN, probeUnderstood('query'), TOTAL_LINE, READBACK];
    expect(h.spoken()).toEqual(said);
    expect(h.session.gate.pending()?.state).toBe('reading');
    await h.settle(WORDS_AWAITED_MS);
    expect(h.spoken()).toEqual(said);
  });

  it('[F10] a second sound after the line gives nothing more, and the next question that a sound ends gives the line again', async () => {
    const h = harness();
    await questionCutOff(h);
    await h.settle(WORDS_AWAITED_MS);
    h.interrupt();
    await h.settle(WORDS_AWAITED_MS * 2);
    expect(h.spoken()).toEqual([probeGreeting(), ASK_AGAIN]);

    await askAndCutOff(h);
    await h.settle(WORDS_AWAITED_MS - 1);
    expect(h.count(ASK_AGAIN)).toBe(1);
    await h.settle(1);
    expect(h.spoken()).toEqual([probeGreeting(), ASK_AGAIN, ASK_AGAIN]);
  });

  it.each([
    ['that a sound ended', true],
    ['that the new one replaced', false],
  ])(
    '[F10] the late answer to an earlier question %s starts no wait while the new one is worked out',
    async (_name, sound) => {
      const provider = lateProvider();
      const h = harness({ provider });
      await h.settle();
      h.speak(QUESTION);
      await h.settle();
      if (sound) h.interrupt();
      h.speak('help me');
      await h.settle();
      expect(provider.answers).toHaveLength(2);
      provider.answers[0]?.({ ok: true, intent: { kind: 'query', field: 'total' } });
      await h.settle(WORDS_AWAITED_MS * 2);
      expect(h.spoken()).toEqual([probeGreeting(), oneMoment()]);
      provider.answers[1]?.({ ok: true, intent: { kind: 'help' } });
      await h.settle();
      expect(h.spoken()).toEqual([
        probeGreeting(),
        oneMoment(),
        probeUnderstood('help'),
        TOTAL_LINE,
        READBACK,
      ]);
    },
  );

  it('[F10] the wait counts from the sound, however late the dropped answer comes', async () => {
    const provider = lateProvider();
    const h = harness({ provider });
    await h.settle();
    h.speak(QUESTION);
    await h.settle();
    h.interrupt();
    await h.settle(WORDS_AWAITED_MS - 1);
    provider.answers[0]?.({ ok: true, intent: { kind: 'query', field: 'total' } });
    await h.settle(1);
    expect(h.spoken()).toEqual([probeGreeting(), ASK_AGAIN]);
    await h.settle(WORDS_AWAITED_MS * 2);
    expect(h.spoken()).toEqual([probeGreeting(), ASK_AGAIN]);
  });

  it('[F10] a question that star ended starts no wait, whatever sound or late answer follows', async () => {
    const provider = lateProvider();
    const h = harness({ provider });
    await h.settle();
    h.speak(QUESTION);
    await h.settle();
    h.press('*');
    await h.settle();
    h.interrupt();
    h.press('*');
    await h.settle();
    h.interrupt();
    provider.answers[0]?.({ ok: true, intent: { kind: 'query', field: 'total' } });
    await h.settle();
    expect(h.flowTimers()).toEqual([]);
    await h.settle(WORDS_AWAITED_MS * 2);
    expect(h.spoken()).toEqual([probeGreeting(), PAUSED, RESUMED]);
  });

  it('[F10] in the keypad test after it, six pairs of a 5 and words, each with an interrupt, give no line and set no timer of the flow', async () => {
    const h = harness();
    await questionCutOff(h);
    await toArmed(h);
    const before = h.spoken();
    for (let pair = 0; pair < 6; pair += 1) {
      h.press('5');
      await h.settle(300);
      h.interrupt();
      h.speak('wait', false);
      expect(h.flowTimers()).toEqual([]);
      await h.settle(1_000);
      h.speak('wait a moment');
      expect(h.flowTimers()).toEqual([]);
      await h.settle(WORDS_AWAITED_MS + 1);
    }
    expect(h.spoken()).toEqual(before);
    expect(h.session.gate.pending()?.state).toBe('armed');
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

  it('[T06][F10] after three interrupted readings the line names 7 and 2 and no keypad menu, and each does what it says', async () => {
    const stopped =
      'The message was interrupted three times, so nothing was sent. Press 7 to hear the message again, or 2 to cancel the keypad test.';
    const stoppedCall = async (): Promise<ReturnType<typeof harness>> => {
      const h = harness();
      await toKeypadTest(h);
      for (let cut = 0; cut < 3; cut += 1) {
        expect(h.spoken().at(-1)).toBe(READBACK);
        h.speak('wait a moment');
        await h.settle(h.config.timing.coalesceMs + h.config.timing.alertQuietMs);
      }
      expect(h.spoken().at(-1)).toBe(stopped);
      expect(h.count(READBACK)).toBe(3);
      expect(h.consents()).toBe(0);
      return h;
    };
    const again = await stoppedCall();
    again.press('7');
    await again.settle();
    expect(again.spoken().at(-1)).toBe(READBACK);

    const ended = await stoppedCall();
    ended.press('2');
    await ended.settle();
    expect(ended.spoken().slice(-2)).toEqual([probeConsentResult('cancelled'), probeGoodbye()]);
    for (const h of [again, ended]) {
      expect(h.count(stopped)).toBe(1);
      expect(h.consents()).toBe(0);
    }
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

  it('[T06] hash and other digits do nothing while the keypad test is armed', async () => {
    const h = harness();
    await toArmed(h);
    const before = h.spoken().length;
    h.press('#0');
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

  it('[T06] 120 seconds give the expired line, then goodbye and the end', async () => {
    const h = harness();
    await toKeypadTest(h);
    expect(PROBE_DRAFT_LIFE_MS).toBe(120_000);
    expect(h.session.gate.pending()?.expiresAt).toBe(h.scheduler.now() + 120_000);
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

  it('[T06] with the fail-closed tracker no keys or speech give the fresh line, each key before 2 gets the uncertain line, and 2 ends the keypad test as cancelled', async () => {
    const h = harness({ tracker: 'fail-closed' });
    await toKeypadTest(h);
    let uncertain = 0;
    let cancelled = false;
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
      const heardBefore = h.spoken().length;
      if (step === '2') {
        // 2 is not re-prompted: it ends the keypad test as cancelled, then goodbye and the end.
        h.press(step);
        await h.settle();
        cancelled = true;
        expect(h.count(UNCERTAIN)).toBe(uncertain);
        expect(h.spoken().slice(heardBefore)).toEqual([
          probeConsentResult('cancelled'),
          probeGoodbye(),
        ]);
        expect(h.types().at(-1)).toBe('end');
      } else if (cancelled) {
        // After it, nothing more is said.
        if (typeof step === 'string') h.press(step);
        else h.speak(step.say);
        await h.settle(h.config.timing.alertQuietMs);
        expect(h.spoken()).toHaveLength(heardBefore);
      } else if (typeof step === 'string') {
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
    expect(cancelled).toBe(true);
    expect(h.consents()).toBe(0);
    expect(h.count(probeConsentResult('fresh'))).toBe(0);
    expect(h.count(probeConsentResult('uncertain'))).toBe(0);
    expect(endReasons(h)).toEqual(['cancelled']);

    // The keypad test is over: no expiry follows, and the call was ended once.
    await h.settle(PROBE_DRAFT_LIFE_MS);
    expect(h.spoken().slice(-2)).toEqual([probeConsentResult('cancelled'), probeGoodbye()]);
    expect(h.count(probeConsentResult('expired'))).toBe(0);
    expect(h.types().filter((type) => type === 'end')).toHaveLength(1);
    expect(h.count(probeConsentResult('fresh'))).toBe(0);
  });

  it('[T06] with the fail-closed tracker, keys other than 2 and speech never end the keypad test early: each key gets the uncertain line, and it expires after 120 seconds', async () => {
    const h = harness({ tracker: 'fail-closed' });
    await toKeypadTest(h);
    let uncertain = 0;
    const steps: readonly (string | { readonly say: string })[] = [
      '1',
      { say: 'yes' },
      '1',
      '7',
      { say: 'send it' },
      '1',
      '#',
      '9',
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
    expect(h.count(probeConsentResult('cancelled'))).toBe(0);
    expect(h.types()).not.toContain('end');

    await h.settle(PROBE_DRAFT_LIFE_MS);
    expect(h.spoken().slice(-2)).toEqual([probeConsentResult('expired'), probeGoodbye()]);
    expect(h.types().at(-1)).toBe('end');
    expect(h.count(probeConsentResult('fresh'))).toBe(0);
  });
});

/** A point in the keypad test before the gate armed, reached from a fresh call. */
interface BeforeArming {
  readonly name: string;
  readonly tracker: 'scripted' | 'fail-closed';
  readonly into: (h: Harness) => Promise<void>;
}

const BEFORE_ARMING: readonly BeforeArming[] = [
  {
    name: 'while the keypad-test message plays',
    tracker: 'scripted',
    into: toKeypadTest,
  },
  {
    name: 'inside the guard window after the message finished',
    tracker: 'scripted',
    into: async (h) => {
      await toKeypadTest(h);
      finishReadback(h);
      await h.settle(h.config.timing.consentGuardMs - 1);
    },
  },
  {
    name: 'while the message waits to be read again after speech',
    tracker: 'scripted',
    into: async (h) => {
      await toKeypadTest(h);
      h.speak('wait a moment');
      await h.settle();
    },
  },
  {
    name: 'after an interrupt message',
    tracker: 'scripted',
    into: async (h) => {
      await toKeypadTest(h);
      h.interrupt();
      await h.settle();
    },
  },
  {
    name: 'while the message plays again after 7',
    tracker: 'scripted',
    into: async (h) => {
      await toArmed(h);
      h.press('7');
      await h.settle();
      expect(h.session.gate.pending()?.state).toBe('reading');
    },
  },
  {
    name: 'in the keypad test opened again by star, while paused',
    tracker: 'scripted',
    into: async (h) => {
      await toKeypadTest(h);
      h.press('*');
      await h.settle();
      expect(h.session.paused()).toBe(true);
    },
  },
  {
    name: 'with the fail-closed tracker, at once',
    tracker: 'fail-closed',
    into: toKeypadTest,
  },
  {
    name: 'with the fail-closed tracker, after the uncertain line',
    tracker: 'fail-closed',
    into: async (h) => {
      await toKeypadTest(h);
      h.press('1');
      await h.settle();
      expect(h.spoken().slice(-2)).toEqual([UNCERTAIN, READBACK]);
    },
  },
  {
    name: 'with the fail-closed tracker, after speech',
    tracker: 'fail-closed',
    into: async (h) => {
      await toKeypadTest(h);
      h.speak('send it');
      await h.settle(h.config.timing.alertQuietMs);
    },
  },
  {
    name: 'with the fail-closed tracker, while paused',
    tracker: 'fail-closed',
    into: async (h) => {
      await toKeypadTest(h);
      h.press('*');
      await h.settle();
      expect(h.session.paused()).toBe(true);
    },
  },
];

describe('[T06] the probe keypad test: 2 at any time', () => {
  it.each(BEFORE_ARMING)(
    '[T06] a 2 before the gate armed, $name, gives the cancelled line, then goodbye and the end; nothing is sent',
    async ({ tracker, into }) => {
      const h = harness({ tracker });
      await into(h);
      expect(h.session.gate.pending()?.state).toBe('reading');
      const heardBefore = h.spoken().length;
      const uncertain = h.count(UNCERTAIN);
      h.press('2');
      await h.settle();
      expect(h.spoken().slice(heardBefore)).toEqual([
        probeConsentResult('cancelled'),
        probeGoodbye(),
      ]);
      expect(h.types().at(-1)).toBe('end');
      expect(h.count(UNCERTAIN)).toBe(uncertain);
      expect(endReasons(h).at(-1)).toBe('cancelled');
      // Nothing follows: a later 1 sends nothing and no expiry line comes.
      h.press('1');
      await h.settle(PROBE_DRAFT_LIFE_MS);
      expect(h.spoken().slice(heardBefore)).toEqual([
        probeConsentResult('cancelled'),
        probeGoodbye(),
      ]);
      expect(h.consents()).toBe(0);
      expect(h.count(probeConsentResult('fresh'))).toBe(0);
      expect(h.types().filter((type) => type === 'end')).toHaveLength(1);
    },
  );
});

/** The session as the flow sees it, recording every value handed to the gate's `understood`. */
function viewRecordingUnderstood(session: CallSession, understood: unknown[]): FlowSession {
  const { gate } = session;
  return {
    handle: session.handle,
    turns: session.turns,
    input: session.input,
    speech: session.speech,
    playback: session.playback,
    gate: {
      begin: (request) => gate.begin(request),
      pending: () => gate.pending(),
      interrupted: (signal) => {
        gate.interrupted(signal);
      },
      end: (reason) => {
        gate.end(reason);
      },
      understood: (turn) => {
        understood.push(turn);
        gate.understood(turn);
      },
    },
    get ended(): boolean {
      return session.ended;
    },
    paused: () => session.paused(),
    setPaused: (next) => {
      session.setPaused(next);
    },
    end: () => {
      session.end();
    },
  };
}

/** The results of the gate the probe logged, in order. */
function gateResults(h: Harness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'probeGateKey')
    .map((record) => record.gateResult);
}

describe('[T06] the probe keypad test: speech never holds a 1 on the test call', () => {
  it('[T06] speech once the keypad test is armed holds nothing: a 1 after it gives the fresh line once', async () => {
    const h = harness();
    await toArmed(h);
    h.speak('what is the total');
    await h.settle();
    expect(h.session.gate.pending()?.state).toBe('armed');
    h.press('1');
    await h.settle();
    expect(h.consents()).toBe(1);
    expect(h.count(probeConsentResult('fresh'))).toBe(1);
    expect(h.spoken().slice(-2)).toEqual([probeConsentResult('fresh'), probeGoodbye()]);
    expect(h.types().at(-1)).toBe('end');
    expect(gateResults(h)).toEqual(['consented']);
  });

  it('[T06] speech over the keypad-test message holds nothing: once the message read again finished and the guard passed, a 1 gives the fresh line', async () => {
    const h = harness();
    await toKeypadTest(h);
    h.speak('wait a moment');
    await h.settle(h.config.timing.alertQuietMs);
    expect(h.count(READBACK)).toBe(2);
    finishReadback(h);
    await h.settle(h.config.timing.consentGuardMs);
    expect(h.session.gate.pending()?.state).toBe('armed');
    h.press('1');
    await h.settle();
    expect(h.consents()).toBe(1);
    expect(h.count(probeConsentResult('fresh'))).toBe(1);
    expect(gateResults(h)).not.toContain('held');
  });

  it('[T06] the probe says it has worked out each speech turn: at once when it does not ask the language service, and for its question when the answer comes back', async () => {
    const h = harness();
    h.intents.script(QUESTION, {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 1_000,
    });
    await h.settle();
    const understood: unknown[] = [];
    const view = viewRecordingUnderstood(h.session, understood);

    // In the question stage, speech outside conversation mode is not asked: said at once.
    const menu = h.session.turns.begin();
    h.flow.speech({ turn: menu, text: QUESTION, mode: 'menu' }, view);
    expect(understood).toEqual([menu]);
    expect(h.intents.calls).toBe(0);

    // The question goes to the language service: said when the answer comes back.
    const question = h.session.turns.begin();
    h.flow.speech({ turn: question, text: QUESTION, mode: 'conversation' }, view);
    await h.settle();
    expect(h.intents.calls).toBe(1);
    expect(understood).toEqual([menu]);
    await h.settle(1_000);
    expect(understood).toEqual([menu, question]);
    expect(h.spoken().at(-1)).toBe(READBACK);

    // In the keypad-test stage nothing goes to the language service: said at once.
    for (const mode of ['menu', 'conversation'] as const) {
      const turn = h.session.turns.begin();
      h.flow.speech({ turn, text: 'send it', mode }, view);
      expect(understood.at(-1)).toBe(turn);
    }
    expect(understood).toHaveLength(4);
    expect(h.intents.calls).toBe(1);
  });

  it('[T06] the probe adds no line for a held key, which the test call never gives', async () => {
    const h = harness();
    await toArmed(h);
    const before = h.spoken().length;
    h.flow.gateKey?.('held', h.session.gate.pending(), h.session);
    await h.settle(h.config.timing.coalesceMs);
    expect(h.spoken()).toHaveLength(before);
    expect(h.session.gate.pending()?.state).toBe('armed');
    expect(h.consents()).toBe(0);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Pause in the probe call
 * ------------------------------------------------------------------------------------------ */

describe('[F03] star pauses and resumes speech interpretation in the probe call', () => {
  it('[F03] in the question stage star pauses, a second star resumes, and the question is still open', async () => {
    const h = harness();
    h.intents.script(QUESTION, { kind: 'intent', intent: { kind: 'query', field: 'total' } });
    await h.settle();
    h.press('*');
    await h.settle();
    expect(h.session.paused()).toBe(true);
    expect(configs(h)).toEqual([PAUSE_CONFIG]);
    expect(h.spoken()).toEqual([probeGreeting(), PAUSED]);
    expect(h.session.gate.pending()).toBeNull();

    h.press('*');
    await h.settle();
    expect(h.session.paused()).toBe(false);
    expect(configs(h)).toEqual([PAUSE_CONFIG, RESUME_CONFIG]);
    expect(h.spoken()).toEqual([probeGreeting(), PAUSED, RESUMED]);
    expect(h.session.gate.pending()).toBeNull();
    expect(h.intents.calls).toBe(0);
    expect(pauseStates(h)).toEqual(['paused', 'resumed']);

    h.speak(QUESTION);
    await h.settle();
    expect(h.spoken()).toEqual([
      probeGreeting(),
      PAUSED,
      RESUMED,
      probeUnderstood('query'),
      TOTAL_LINE,
      READBACK,
    ]);
    expect(h.intents.calls).toBe(1);
  });

  it('[F03] while paused in the question stage a spoken question does nothing and a digit goes on to the total', async () => {
    const h = harness();
    await h.settle();
    h.press('*');
    await h.settle();
    h.speak('what is', false);
    h.speak(QUESTION);
    await h.settle(h.config.timing.modelTimeoutMs);
    expect(h.intents.calls).toBe(0);
    expect(h.spoken()).toEqual([probeGreeting(), PAUSED]);

    h.press('5');
    await h.settle();
    expect(h.spoken()).toEqual([probeGreeting(), PAUSED, TOTAL_LINE, READBACK]);
    expect(h.session.paused()).toBe(true);
    expect(h.session.gate.pending()?.state).toBe('reading');
    expect(h.session.input.mode()).toBe('menu');
  });

  it('[F03] star while the model works on the question drops its answer, and goes on to nothing else', async () => {
    const h = harness();
    h.intents.script(QUESTION, {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 1_000,
    });
    await h.settle();
    h.speak(QUESTION);
    await h.settle();
    h.press('*');
    await h.settle(2_000);
    expect(h.spoken()).toEqual([probeGreeting(), PAUSED]);
    expect(h.intents.calls).toBe(1);
    expect(h.session.gate.pending()).toBeNull();
  });

  it('[F03] in the keypad-test stage star pauses, ends the keypad test as paused and opens a new one at once with a fresh 120 seconds', async () => {
    const h = harness();
    await toKeypadTest(h);
    const first = h.session.gate.pending();
    expect(first?.state).toBe('reading');
    await h.settle(10_000);
    const pressedAt = h.scheduler.now();
    h.press('*');
    await h.settle();

    expect(h.session.paused()).toBe(true);
    expect(configs(h)).toEqual([PAUSE_CONFIG]);
    // The caller hears the pause line, then the keypad-test message again.
    expect(h.spoken().slice(-2)).toEqual([PAUSED, READBACK]);
    expect(h.count(READBACK)).toBe(2);
    const second = h.session.gate.pending();
    expect(second).not.toBeNull();
    expect(second?.id).not.toBe(first?.id);
    expect(second?.state).toBe('reading');
    expect(second?.expiresAt).toBe(pressedAt + PROBE_DRAFT_LIFE_MS);
    expect(endReasons(h)).toEqual(['paused']);
    expect(h.count(probeConsentResult('cancelled'))).toBe(0);
    expect(h.count(probeGoodbye())).toBe(0);
    expect(h.types()).not.toContain('end');
    expect(h.consents()).toBe(0);
  });

  it('[T06] after star in the keypad-test stage, a 1 while paused is early until the new message finished and the guard passed, then consents once', async () => {
    const h = harness();
    await toKeypadTest(h);
    const [oldReadback] = scripted(h)
      .sent()
      .filter((utterance) => utterance.text === READBACK);
    if (oldReadback === undefined) throw new Error('no readback was sent');
    h.press('*');
    await h.settle();

    h.press('1');
    await h.settle(h.config.timing.coalesceMs);
    expect(h.spoken().at(-1)).toBe(probeConsentResult('early'));
    expect(h.consents()).toBe(0);

    // Speech while paused does nothing: no interruption, no model request.
    h.speak('yes send it');
    await h.settle(h.config.timing.alertQuietMs);
    expect(h.intents.calls).toBe(1);
    expect(h.count(READBACK)).toBe(2);

    // The message that was read before the star is no evidence for the new keypad test.
    scripted(h).finish(oldReadback.id);
    await h.settle(h.config.timing.consentGuardMs);
    expect(h.session.gate.pending()?.state).toBe('reading');
    h.press('1');
    await h.settle(h.config.timing.coalesceMs);
    expect(h.consents()).toBe(0);

    finishReadback(h);
    await h.settle(h.config.timing.consentGuardMs);
    expect(h.session.gate.pending()?.state).toBe('armed');
    expect(h.session.paused()).toBe(true);
    h.press('1');
    await h.settle();
    expect(h.consents()).toBe(1);
    expect(h.count(probeConsentResult('fresh'))).toBe(1);
    expect(h.spoken().slice(-2)).toEqual([probeConsentResult('fresh'), probeGoodbye()]);
    expect(h.types().at(-1)).toBe('end');
  });

  it('[F03] a second star in the keypad-test stage resumes and leaves the open keypad test exactly as it is', async () => {
    const h = harness();
    await toKeypadTest(h);
    h.press('*');
    await h.settle();
    const open = h.session.gate.pending();
    expect(open?.state).toBe('reading');

    h.press('*');
    await h.settle();
    expect(h.session.paused()).toBe(false);
    expect(configs(h)).toEqual([PAUSE_CONFIG, RESUME_CONFIG]);
    expect(h.spoken().at(-1)).toBe(RESUMED);
    expect(h.count(READBACK)).toBe(2);
    expect(h.session.gate.pending()).toEqual(open);
    expect(endReasons(h)).toEqual(['paused']);
    expect(h.count(probeConsentResult('cancelled'))).toBe(0);
    expect(h.types()).not.toContain('end');

    finishReadback(h);
    await h.settle(h.config.timing.consentGuardMs);
    h.press('1');
    await h.settle();
    expect(h.consents()).toBe(1);
  });

  it('[F03] star while the keypad test is armed ends it as paused, consents nothing, and the new keypad test is unarmed', async () => {
    const h = harness();
    await toArmed(h);
    h.press('*');
    await h.settle();
    expect(h.session.paused()).toBe(true);
    expect(endReasons(h)).toEqual(['paused']);
    expect(h.session.gate.pending()?.state).toBe('reading');
    expect(h.spoken().slice(-2)).toEqual([PAUSED, READBACK]);
    h.press('1');
    await h.settle(h.config.timing.coalesceMs);
    expect(h.spoken().at(-1)).toBe(probeConsentResult('early'));
    expect(h.consents()).toBe(0);
  });

  it('[T06] a keypad test opened by star expires 120 seconds after the star while paused, with the expired line', async () => {
    const h = harness();
    await toKeypadTest(h);
    await h.settle(20_000);
    h.press('*');
    await h.settle();
    await h.settle(PROBE_DRAFT_LIFE_MS - 1);
    expect(h.count(probeConsentResult('expired'))).toBe(0);
    expect(h.types()).not.toContain('end');
    await h.settle(1);
    expect(h.spoken().slice(-2)).toEqual([probeConsentResult('expired'), probeGoodbye()]);
    expect(h.types().at(-1)).toBe('end');
    expect(h.session.paused()).toBe(true);
    expect(endReasons(h)).toEqual(['paused', 'expired']);
    expect(h.consents()).toBe(0);
  });

  it('[F03] star pressed again and again never gives the cancelled line, the goodbye or a hang-up', async () => {
    const h = harness();
    await toKeypadTest(h);
    for (let press = 0; press < 5; press += 1) {
      h.press('*');
      await h.settle();
    }
    expect(h.session.paused()).toBe(true);
    expect(pauseStates(h)).toEqual(['paused', 'resumed', 'paused', 'resumed', 'paused']);
    expect(endReasons(h)).toEqual(['paused', 'paused', 'paused']);
    expect(h.count(READBACK)).toBe(4);
    expect(h.session.gate.pending()?.state).toBe('reading');
    expect(h.count(probeConsentResult('cancelled'))).toBe(0);
    expect(h.count(probeGoodbye())).toBe(0);
    expect(h.types()).not.toContain('end');
    expect(h.consents()).toBe(0);
  });

  it('[F03] star after the keypad test is over does nothing but its log line', async () => {
    const h = harness();
    await toArmed(h);
    h.press('1');
    await h.settle();
    expect(h.consents()).toBe(1);
    const before = h.spoken().length;
    h.press('*');
    await h.settle(PROBE_DRAFT_LIFE_MS);
    expect(h.session.paused()).toBe(false);
    expect(configs(h)).toEqual([]);
    expect(h.spoken()).toHaveLength(before);
    expect(pauseStates(h)).toEqual([]);
    expect(h.capture.records().filter((record) => record.event === 'probeKey')).toHaveLength(1);
  });
});

describe('[T06] the probe keypad test after an interrupt message alone', () => {
  it('[T06] the keypad-test message is read again only at the hold limit after the interrupt, not after the quiet window', async () => {
    const h = harness();
    await toKeypadTest(h);
    const { alertQuietMs } = h.config.timing;
    const replayAt = Math.max(REPLAY_HOLD_LIMIT_MS, alertQuietMs);
    expect(alertQuietMs).toBeLessThan(replayAt);
    h.interrupt();
    await h.settle(alertQuietMs);
    expect(h.count(READBACK)).toBe(1);
    await h.settle(replayAt - alertQuietMs - 1);
    expect(h.count(READBACK)).toBe(1);
    await h.settle(1);
    expect(h.count(READBACK)).toBe(2);
    expect(h.spoken().at(-1)).toBe(READBACK);
    expect(h.session.gate.pending()?.state).toBe('reading');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The strict keypad check
 * ------------------------------------------------------------------------------------------ */

describe('[T15] the strict keypad check of the probe flow log', () => {
  it('[T15] the check after each test fails on one key logged through the flow’s logger', async () => {
    const h = harness();
    await h.settle();
    h.press('*');
    await h.settle();
    expectNoKeypadCharacter(h.capture);
    h.logger.info({ pressed: '4' }, 'a key was pressed');
    expect(h.capture.lines.join('')).toContain('"pressed":"4"');
    expect(() => {
      expectNoKeypadCharacter(h.capture);
    }).toThrow();
    // The routine run after each test throws on it as well. It has now taken every capture of
    // this test, so the run after this test finds nothing left to check.
    expect(capturesOfThisTest).toEqual([h.capture]);
    expect(() => {
      checkCapturesOfThisTest();
    }).toThrow();
    expect(capturesOfThisTest).toEqual([]);
  });

  it('[T15] the check removes nothing beyond the logger’s own numbers, not even the count of messages dropped before the start', () => {
    const h = harness();
    for (const fields of [
      { event: 'earlyMessagesDropped', count: 4 },
      { event: 'relayError', count: 4 },
      { event: 'earlyMessagesDropped', count: '4' },
      { event: 'earlyMessagesDropped', count: 4, total: 4 },
      { event: 'probeKey', stage: '*' },
    ]) {
      h.capture.clear();
      h.logger.warn(fields, 'a line with a keypad character');
      expect(() => {
        expectNoKeypadCharacter(h.capture);
      }).toThrow();
    }
    h.capture.clear();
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
