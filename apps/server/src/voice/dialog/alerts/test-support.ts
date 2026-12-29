import { CallHandleSchema, CallSidSchema, type Sku } from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, expect } from 'vitest';

import {
  SAMPLE_LINES,
  createFakeFacades,
  type FakeFacades,
  type FakeLineSeed,
} from '../../../../../../tests/support/fake-facade/index.js';
import type { IntentProvider } from '../../../ai/index.js';
import { loadConfig, type AppConfig } from '../../../config/index.js';
import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../logging/index.js';
import type {
  BasketNotice,
  LineFacts,
  QueryFacade,
  VoiceFacades,
} from '../../../services/facade.js';
import {
  createCallSession,
  createScriptedPlaybackTracker,
  type CallFlow,
  type CallSession,
  type Confirmation,
  type ConfirmationEndReason,
  type FlowSession,
  type ScriptedPlaybackTracker,
  type SpeechQueue,
  type SpeechTurn,
  type Utterance,
  type UtteranceId,
} from '../../session/index.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { DtmfKey, OutboundRelayMessage, RelaySocketPort } from '../../twilio/types.js';
import { yesNo } from '../spoken/index.js';
import type { DialogDeps } from '../types.js';

/*
 * One call for the tests of the alerts, help and pause dialogs: the fake facades of the call over
 * its in-memory basket, and a real call session (speech queue, consent gate, turns) over a fake
 * relay socket, with the scripted playback tracker. Time moves only on the fake scheduler. Every
 * text the call sends is kept, in order, and every utterance a dialog queues is recorded.
 *
 * After each test, every call it built is checked: the intent provider was never asked, and no log
 * line holds an item's name, a unit or a keypad character. Nothing here is used by production code.
 */

/** Words of the demo catalog that must never appear in a log line. */
const ITEM_WORDS =
  /\b(?:coffee|instant|filter|bread|rice|tea|packets?|loaf|loaves|bags?|box(?:es)?)\b/i;

/** Long enough for every coalescing window and quiet window of the default timings to pass. */
const SETTLE_MS = 5_000;

export interface CallHarnessOptions {
  /** The basket's lines. Default: the sample basket. */
  readonly lines?: readonly FakeLineSeed[];
  /** A staffed call linked to its lane (the default), or a solo demo. */
  readonly start?: 'linked' | 'solo';
}

export interface CallHarness {
  readonly scheduler: FakeScheduler;
  readonly config: AppConfig;
  readonly facades: FakeFacades;
  /** What every dialog of the call is built with. */
  readonly deps: DialogDeps;
  /** The flow's view of the session, recording every utterance said through it. */
  readonly session: FlowSession;
  /** The session itself, for what only the socket can do. */
  readonly callSession: CallSession;
  readonly tracker: ScriptedPlaybackTracker;
  readonly capture: LineCapture;
  /** Every utterance queued through `session.speech.say`, oldest first. */
  readonly queued: readonly Utterance[];
  /** Every final caller utterance the session handed to the flow. */
  readonly speeches: readonly SpeechTurn[];
  /** Every consent the gate reported. */
  readonly consents: readonly Confirmation[];
  /** Every confirmation the gate reported as ended without consent. */
  readonly endings: readonly {
    readonly confirmation: Confirmation;
    readonly reason: ConfirmationEndReason;
  }[];
  /** Every notice the query facade delivered, oldest first. */
  readonly notices: readonly BasketNotice[];
  /** What the flow does with a key that reaches it. */
  onKey: ((key: DtmfKey) => void) | null;
  /** What the flow does with a final caller utterance. */
  onSpeech: ((turn: SpeechTurn) => void) | null;
  /** Every text sent to the caller, oldest first. */
  said(): string[];
  /** The texts sent since the previous call of `fresh` (or since the start). */
  fresh(): string[];
  advance(ms: number): void;
  /** Lets every coalescing and quiet window pass, so whatever is due is sent. */
  settle(): void;
  press(keys: string): void;
  /** Caller speech: a final prompt, or a partial one. */
  speak(text: string, final?: boolean): void;
  /** The platform reports that the caller cut into the speech. */
  interrupt(): void;
  /** Delivers a notice again to every listener the dialogs subscribed. */
  redeliver(notice: BasketNotice): void;
  /** How many listeners the dialogs have subscribed to the query facade now. */
  listeners(): number;
  /** How many times the intent provider was asked. */
  modelCalls(): number;
  /** The line of an item on the bill now. */
  line(sku: Sku): LineFacts;
}

interface Built {
  readonly harness: CallHarness;
}

const builtInThisTest: Built[] = [];

afterEach(() => {
  for (const { harness } of builtInThisTest.splice(0)) {
    expect(harness.modelCalls(), 'the intent provider was asked').toBe(0);
    const logged = harness.capture.textWithoutLoggerNumbers();
    expect(logged).not.toMatch(ITEM_WORDS);
    expect(logged).not.toMatch(KEYPAD_CHARACTER);
  }
});

function configForTests(): AppConfig {
  // Built at run time: a well-formed session secret, never a real one.
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('The default configuration was refused.');
  return loaded.config;
}

interface FakePort extends RelaySocketPort {
  readonly sent: OutboundRelayMessage[];
}

function fakePort(): FakePort {
  const sent: OutboundRelayMessage[] = [];
  let open = true;
  return {
    sent,
    get open(): boolean {
      return open;
    },
    send(message: OutboundRelayMessage): boolean {
      if (!open) return false;
      sent.push(message);
      return true;
    },
    close(): void {
      open = false;
    },
  };
}

export function callHarness(options: CallHarnessOptions = {}): CallHarness {
  const scheduler = createFakeScheduler(1_000_000);
  const config = configForTests();
  const capture = createLineCapture();
  const handle = CallHandleSchema.parse('dialogcall');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const fakes = createFakeFacades({
    clock: scheduler,
    call: handle,
    lines: options.lines ?? SAMPLE_LINES,
    start: options.start ?? 'linked',
  });

  // The query facade as the dialogs see it: the fake's, with its listeners counted so that a test
  // can deliver a notice to them again.
  const notices: BasketNotice[] = [];
  fakes.query.onNotice((notice) => {
    notices.push(notice);
  });
  const listeners = new Set<(notice: BasketNotice) => void>();
  const query: QueryFacade = {
    view: () => fakes.query.view(),
    onNotice(listener) {
      const off = fakes.query.onNotice(listener);
      listeners.add(listener);
      return () => {
        off();
        listeners.delete(listener);
      };
    },
    close: () => {
      fakes.query.close();
    },
  };
  const facades: VoiceFacades = {
    query,
    draft: fakes.draft,
    request: fakes.request,
    session: fakes.session,
  };

  let modelCalls = 0;
  const intents: IntentProvider = {
    provider: 'fake',
    propose() {
      modelCalls += 1;
      return Promise.resolve({ ok: false, failure: 'unavailable' });
    },
  };

  const speeches: SpeechTurn[] = [];
  const consents: Confirmation[] = [];
  const endings: { confirmation: Confirmation; reason: ConfirmationEndReason }[] = [];
  let real: FlowSession | null = null;

  const flow: CallFlow = {
    prompts: sessionPrompts,
    started(session) {
      real = session;
    },
    key(key) {
      harness.onKey?.(key);
    },
    digitsCollected() {
      // No digit entry in these tests.
    },
    speech(turn) {
      speeches.push(turn);
      harness.onSpeech?.(turn);
    },
    consented(confirmation) {
      consents.push(confirmation);
    },
    confirmationEnded(confirmation, reason) {
      endings.push({ confirmation, reason });
    },
    ended() {
      // Nothing to do.
    },
  };

  const port = fakePort();
  const tracker = createScriptedPlaybackTracker();
  const callSession = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'f'.repeat(32)) },
    port,
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: config.timing,
    tracker,
    flow,
    readAnswer: yesNo,
  });
  callSession.start();
  const startedView = (): FlowSession => {
    if (real === null) throw new Error('The call session did not start its flow.');
    return real;
  };
  const flowView = startedView();

  const queued: Utterance[] = [];
  const speech: SpeechQueue = Object.freeze({
    say(utterance: Utterance): UtteranceId {
      queued.push(utterance);
      return flowView.speech.say(utterance);
    },
    repeat: (): UtteranceId | null => flowView.speech.repeat(),
    cancel: (id: UtteranceId): boolean => flowView.speech.cancel(id),
    waiting: (): number => flowView.speech.waiting(),
  });
  const session: FlowSession = Object.freeze({
    handle: flowView.handle,
    turns: flowView.turns,
    input: flowView.input,
    speech,
    playback: flowView.playback,
    gate: flowView.gate,
    get ended(): boolean {
      return flowView.ended;
    },
    paused: () => flowView.paused(),
    setPaused: (next: boolean) => {
      flowView.setPaused(next);
    },
    end: () => {
      flowView.end();
    },
  });

  const texts = (): string[] =>
    port.sent.flatMap((message) => (message.type === 'text' ? [message.token] : []));
  let seen = 0;

  const deliver = (wire: Record<string, unknown>): void => {
    const message = relayMessages.parseInbound(JSON.stringify(wire));
    if (message.type === 'setup') throw new Error('not a call message');
    callSession.onMessage(message);
  };

  const harness: CallHarness = {
    scheduler,
    config,
    facades: fakes,
    deps: {
      call: handle,
      config,
      logger,
      clock: scheduler,
      scheduler,
      intents,
      facades,
    },
    session,
    callSession,
    tracker,
    capture,
    queued,
    speeches,
    consents,
    endings,
    notices,
    onKey: null,
    onSpeech: null,
    said: texts,
    fresh() {
      const all = texts();
      const recent = all.slice(seen);
      seen = all.length;
      return recent;
    },
    advance(ms) {
      scheduler.advanceBy(ms);
    },
    settle() {
      scheduler.advanceBy(SETTLE_MS);
    },
    press(keys) {
      for (const key of keys) deliver({ type: 'dtmf', digit: key });
    },
    speak(text, final = true) {
      deliver({ type: 'prompt', voicePrompt: text, last: final });
    },
    interrupt() {
      deliver({ type: 'interrupt' });
    },
    redeliver(notice) {
      for (const listener of [...listeners]) listener(notice);
    },
    listeners: () => listeners.size,
    modelCalls: () => modelCalls,
    line(sku) {
      const line = fakes.register.line(sku);
      if (line === null) throw new Error('expected that item on the bill');
      return line;
    },
  };
  builtInThisTest.push({ harness });
  return harness;
}
