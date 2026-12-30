import {
  CallHandleSchema,
  CallSidSchema,
  DraftIdSchema,
  RequestIdSchema,
  VersionSchema,
  type Version,
} from '@hear-my-cart/contracts';
import type { Clock } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, describe, expect, it } from 'vitest';

import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  joinSeparatedDigits,
  type AppLogger,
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
import {
  INTERRUPTION_SIGNALS,
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  SPEECH_PRIORITIES,
  type CallFlow,
  type CallSession,
  type CollectedDigits,
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationRequest,
  type ConfirmationSubject,
  type ConsumedKeyResult,
  type FlowSayOptions,
  type FlowSession,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type SentUtterance,
  type SpeechPriority,
  type SpeechTurn,
  type Turn,
  type Utterance,
  type UtteranceId,
} from '../types.js';
import { ERRORS_FOR_FEED_LOSS, createCallSession } from './call-session.js';

const GUARD_MS = 300;
const QUIET_MS = 1_500;
const COALESCE_MS = 750;
const DRAFT_LIFE_MS = 45_000;

const WELCOME = 'Welcome. Press 2 for a staffed checkout.';
const READBACK = 'Ask the cashier to change two packets to one? Press 1 after the prompt.';
const UNCERTAIN = 'I could not confirm that the message finished playing, so nothing was sent.';
const NOT_COUNTED = 'Nothing was sent yet.';
const TOO_EARLY = 'That came too early.';
const STOPPED = 'The message was interrupted three times, so nothing was sent.';
const FEED_LOSS = 'There is a connection problem.';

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

/**
 * What the test flow does besides recording each call. Set by each test. Each is handed what the
 * session hands the flow: its view of the session.
 */
interface Behaviour {
  started?: (session: FlowSession) => void;
  key?: (key: DtmfKey, session: FlowSession) => void;
  digitsCollected?: (entry: CollectedDigits, session: FlowSession) => void;
  speech?: (turn: SpeechTurn, session: FlowSession) => void;
  consented?: (confirmation: Confirmation, session: FlowSession) => void;
  confirmationEnded?: (
    confirmation: Confirmation,
    reason: ConfirmationEndReason,
    session: FlowSession,
  ) => void;
  gateKey?: (result: ConsumedKeyResult, pending: Confirmation | null, session: FlowSession) => void;
  ended?: (source: CallEndSource, session: FlowSession) => void;
}

interface Harness {
  readonly session: CallSession;
  readonly scheduler: FakeScheduler;
  readonly port: FakePort;
  readonly tracker: PlaybackTracker;
  readonly capture: LineCapture;
  /** The logger the session writes to; its lines go to `capture`. */
  readonly logger: AppLogger;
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
  /**
   * Runs each time the session reads its clock, while set. A hook that throws makes that reading
   * fail, which is how a test makes the consent gate fail on a key.
   */
  readonly clockHook: { current: (() => void) | null };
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
  // Every line of the test is checked for keypad characters after it.
  capturesOfThisTest.push(capture);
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
  const clockHook: Harness['clockHook'] = { current: null };
  const clock: Clock = {
    now: () => {
      clockHook.current?.();
      return scheduler.now();
    },
  };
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
      answerNotCounted: () => NOT_COUNTED,
      answerTooEarly: () => TOO_EARLY,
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
    clock,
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
    logger,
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
    clockHook,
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

const consentCount = (h: Harness): number =>
  h.calls.filter((call) => call.step === 'consented').length;

/** What the gate did with each key it consumed, as the flow was told. */
const reports = (h: Harness): string[] =>
  h.calls.flatMap((call) => (call.step === 'gateKey' ? [call.result] : []));

/**
 * A 1 has just been held. Nothing was sent: the caller is told so and hears the question again, and no
 * further 1 sends anything before that reading was heard to its end and the guard window has passed.
 * Then one 1 does, once.
 */
function expectOnlyAfterTheNewReading(h: Harness): void {
  const before = consentCount(h);
  const said = h.tokens().length;
  expect(h.session.gate.pending()).toMatchObject({ state: 'reading' });
  h.press('1');
  h.scheduler.advanceBy(0);
  expect(h.tokens().slice(said)).toEqual([NOT_COUNTED, READBACK]);
  h.press('1');
  h.finishReadback();
  h.press('1');
  h.scheduler.advanceBy(GUARD_MS);
  expect(consentCount(h), 'nothing is sent before the question was heard again').toBe(before);
  expect(h.tokens().slice(said), 'and nothing more is said').toEqual([NOT_COUNTED, READBACK]);
  h.press('1');
  expect(consentCount(h)).toBe(before + 1);
  h.press('1');
  expect(consentCount(h)).toBe(before + 1);
}

/** A small deterministic generator, so that a failing walk can be run again from its seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** A key 1 and a playback event as the socket would hand them over, for a flow to try to forge. */
const FORGED_KEY = relayMessages.parseInbound(JSON.stringify({ type: 'dtmf', digit: '1' }));
const FORGED_EVENT = relayMessages.parseInbound(
  JSON.stringify({ type: 'info', name: 'agentSpeaking', value: 'off' }),
);

/**
 * Looks for one member on one of the flow's views: with `in`, with `Reflect.get` (calling it with
 * each list of arguments when it is a function), and by assigning one. Records each way that
 * worked. Never throws.
 */
function tryMember(
  open: string[],
  owner: object,
  path: string,
  name: string,
  calls: readonly (readonly unknown[])[],
): void {
  const target = owner as Record<string, unknown>;
  if (name in target) open.push(`${path}.${name} is there`);
  const member: unknown = Reflect.get(target, name);
  if (typeof member === 'function') {
    open.push(`${path}.${name} can be read`);
    for (const args of calls) {
      try {
        Reflect.apply(member, target, args);
      } catch {
        // Whatever the call did is what the test looks at.
      }
    }
  }
  try {
    target[name] = () => 'consented';
    open.push(`${path}.${name} can be assigned`);
  } catch {
    // A frozen view refuses the assignment.
  }
  if (name in target) open.push(`${path}.${name} is there after an assignment`);
}

/**
 * Tries these routes from the flow's side and returns the ones that were open:
 * - on the view of the session: `onMessage` (called with a forged key 1 and a forged playback
 *   event if found), `onClosed` and `start`;
 * - on the view of the gate: `key` (called with 1 if found);
 * - on the view of the tracker: `observe`, `utteranceSent`, `answer` and `onChange` (each called
 *   with forged evidence if found);
 * each looked for with `in` and `Reflect.get` and set by assignment. It also reads the pending
 * confirmation and reports every interruption signal, no signal included. It holds no
 * expectation and never throws, because the session catches what a flow throws: the test checks
 * what it returns, and whether anything consented.
 */
function tryRoutesThroughTheView(session: FlowSession): string[] {
  const open: string[] = [];
  const readback = session.gate.pending()?.utteranceId ?? null;
  const forgedSend = {
    id: readback ?? ('uforged' as UtteranceId),
    priority: 'answer',
    text: 'forged',
    sentAt: 0,
  } satisfies SentUtterance;
  tryMember(open, session, 'session', 'onMessage', [[FORGED_KEY], [FORGED_EVENT]]);
  tryMember(open, session, 'session', 'onClosed', [['socket']]);
  tryMember(open, session, 'session', 'start', [[]]);
  tryMember(open, session.gate, 'gate', 'key', [['1']]);
  tryMember(open, session.playback, 'playback', 'observe', [[FORGED_EVENT]]);
  tryMember(open, session.playback, 'playback', 'utteranceSent', [[forgedSend]]);
  tryMember(open, session.playback, 'playback', 'answer', [[forgedSend.id]]);
  tryMember(open, session.playback, 'playback', 'onChange', [[() => undefined]]);
  for (const signal of [undefined, ...INTERRUPTION_SIGNALS]) session.gate.interrupted(signal);
  session.gate.pending();
  return open;
}

/** Starts a harness built with `start: false`, and returns the view its flow was handed. */
function startedView(h: Harness): FlowSession {
  const handed: FlowSession[] = [];
  const before = h.behaviour.started;
  h.behaviour.started = (session) => {
    handed.push(session);
    before?.(session);
  };
  h.session.start();
  const view = handed[0];
  if (view === undefined) throw new Error('the flow was not started');
  return view;
}

/** A scripted tracker that also keeps every inbound message it is shown. */
function countingTracker(): {
  readonly tracker: ScriptedPlaybackTracker;
  readonly observed: RelayCallMessage[];
} {
  const scripted = createScriptedPlaybackTracker();
  const observed: RelayCallMessage[] = [];
  const tracker: ScriptedPlaybackTracker = {
    variant: 'scripted',
    utteranceSent: (utterance) => scripted.utteranceSent(utterance),
    observe: (message) => {
      observed.push(message);
      scripted.observe(message);
    },
    answer: (id) => scripted.answer(id),
    onChange: (listener) => scripted.onChange(listener),
    observedShapes: () => scripted.observedShapes(),
    sent: () => scripted.sent(),
    lastSent: () => scripted.lastSent(),
    finish: (id) => scripted.finish(id),
    interrupt: (id) => scripted.interrupt(id),
  };
  return { tracker, observed };
}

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
    // The flow gets a view of the tracker, never the tracker itself.
    expect(h.session.playback).not.toBe(h.tracker);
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
    // One line says that messages were dropped, with the call's handle and no count.
    const dropped = h.capture.records().filter((r) => r.event === 'earlyMessagesDropped');
    expect(dropped).toEqual([expect.objectContaining({ call: 'callhandle' })]);
    expect(dropped[0]).not.toHaveProperty('count');
    // Keys after the start are handled as usual.
    h.press('3');
    expect(keysToFlow(h)).toEqual(['3']);
  });

  it('[T15] after more than 999 keys before the start, the one line about them carries no number and no run of four digits reaches the log', () => {
    const h = harness({ start: false });
    // Enough keys that a count of them would take four digits.
    for (let count = 0; count < 999 + 50; count += 1) h.press('5');
    h.session.start();
    const dropped = h.capture.records().filter((r) => r.event === 'earlyMessagesDropped');
    // One line, whose only numbers are the logger's own level and time: no count, no other field.
    expect(dropped).toEqual([
      {
        level: 40,
        time: expect.any(Number) as unknown,
        call: 'callhandle',
        event: 'earlyMessagesDropped',
        msg: 'messages that arrived before the start were dropped',
      },
    ]);
    // Beyond the logger's own numbers, nothing in the log holds a digit.
    expect(h.capture.textWithoutLoggerNumbers()).not.toMatch(/\p{Nd}/u);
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
    h.press('173#0');
    expect(keysToFlow(h)).toEqual([]);
    h.press('*');
    expect(keysToFlow(h)).toEqual(['*']);
    // 2 is the gate's as well, before arming too: it cancels the confirmation.
    h.press('2');
    expect(keysToFlow(h)).toEqual(['*']);
    expect(h.calls.at(-1)).toMatchObject({ step: 'confirmationEnded', reason: 'cancelled' });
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

  it('[T12] in a code entry # reaches the flow’s key once for each press, with the digits kept, and neither * nor any digit ever does', () => {
    const h = harness({ start: false });
    h.behaviour.started = (session) => {
      session.input.collect({ mode: 'codeDigits', length: 6, idleClearMs: 10_000 });
    };
    h.session.start();
    h.press('480#');
    expect(h.calls).toEqual([{ step: 'started' }, { step: 'key', key: '#' }]);
    h.press('257');
    const firstCode = {
      step: 'digitsCollected',
      entry: { mode: 'codeDigits', digits: '480257' },
    };
    expect(h.calls).toEqual([{ step: 'started' }, { step: 'key', key: '#' }, firstCode]);
    // Every other key of the keypad, with no digit held, with some held and after a star.
    h.press('*0123*456789');
    expect(h.calls).toEqual([
      { step: 'started' },
      { step: 'key', key: '#' },
      firstCode,
      { step: 'digitsCollected', entry: { mode: 'codeDigits', digits: '456789' } },
    ]);
    h.press('#');
    expect(keysToFlow(h)).toEqual(['#', '#']);
    expect(h.maxDepth()).toBe(1);
  });

  it('[T06] with a confirmation pending, the keys the gate consumes never reach a digit entry', () => {
    const h = harness({ start: false });
    h.behaviour.started = (session) => {
      session.input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    };
    h.session.start();
    openConfirmation(h);
    h.press('17#');
    expect(h.steps()).toEqual(['started']);
    // 2 cancels the confirmation; the entry does not see it either.
    h.press('2');
    expect(h.steps()).toEqual(['started', 'confirmationEnded']);
    // With nothing pending, keys reach the entry, which holds none of the keys above.
    h.press('35#');
    expect(h.calls.at(-1)).toEqual({
      step: 'digitsCollected',
      entry: { mode: 'quantityDigits', digits: '35' },
    });
  });
});

describe('[T06] call session: what the flow sees of the gate and the tracker', () => {
  it('[T06] the flow’s view of the gate has no key and no heard at run time, only begin, end, interrupted, pending and understood', () => {
    const h = harness();
    const view = h.session.gate as unknown as Record<string, unknown>;
    for (const name of ['key', 'heard']) {
      expect(name in h.session.gate).toBe(false);
      expect(view[name]).toBeUndefined();
    }
    expect(Reflect.ownKeys(h.session.gate).sort()).toEqual([
      'begin',
      'end',
      'interrupted',
      'pending',
      'understood',
    ]);
    expect(Object.getPrototypeOf(h.session.gate)).toBe(Object.prototype);
    expect(Object.isFrozen(h.session.gate)).toBe(true);
    // Neither can be added to it.
    expect(() => {
      view.key = () => 'consented';
    }).toThrow(TypeError);
    expect(() => {
      view.heard = () => undefined;
    }).toThrow(TypeError);
    expect('key' in h.session.gate).toBe(false);
    expect('heard' in h.session.gate).toBe(false);
  });

  it('[T06] the flow’s view of the tracker is its recorded shapes only, not the tracker', () => {
    const h = harness({ tracker: 'fail-closed' });
    const view = h.session.playback as unknown as Record<string, unknown>;
    expect(h.session.playback).not.toBe(h.tracker);
    expect(Reflect.ownKeys(h.session.playback)).toEqual(['observedShapes']);
    for (const name of ['observe', 'utteranceSent', 'answer', 'onChange', 'variant']) {
      expect(name in h.session.playback).toBe(false);
      expect(view[name]).toBeUndefined();
    }
    expect(Object.isFrozen(h.session.playback)).toBe(true);
    h.deliver({ type: 'info', name: 'agentSpeaking', value: 'off' });
    expect(h.session.playback.observedShapes()).toEqual(h.tracker.observedShapes());
    expect(h.session.playback.observedShapes()).toHaveLength(1);
  });

  it('[T06] with an armed confirmation, the routes tried through the flow’s view from its key, speech and gateKey calls and from a timer are closed and nothing consents; after that speech a key 1 from the socket is held, and only one after the question was heard again consents, once', () => {
    const h = harness({ reportKeys: true, start: false });
    const view = startedView(h);
    const routes: string[][] = [];
    h.behaviour.key = (_key, session) => routes.push(tryRoutesThroughTheView(session));
    h.behaviour.speech = (_turn, session) => routes.push(tryRoutesThroughTheView(session));
    h.behaviour.gateKey = (_result, _pending, session) =>
      routes.push(tryRoutesThroughTheView(session));
    armedConfirmation(h);

    // A timer of the flow's, holding the view it was handed when the call started.
    h.scheduler.schedule(10, () => routes.push(tryRoutesThroughTheView(view)));
    // Star is left to the flow, 5 is reported to it, and a final prompt is its speech.
    h.press('*');
    h.press('5');
    h.speak('yes send it');
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);

    expect(routes).toEqual([[], [], [], []]);
    expect(h.capture.records().filter((record) => record.event === 'flowFailed')).toEqual([]);
    expect(consentCount(h)).toBe(0);
    expect(h.session.gate.pending()).toMatchObject({ state: 'armed', interruptions: 0 });
    expect(h.session.ended).toBe(false);
    // Nothing was read again.
    expect(h.tokens()).toEqual([READBACK]);

    // The flow never said it had worked out the speech: a 1 is held and sends nothing.
    h.press('1');
    expect(consentCount(h)).toBe(0);
    expect(reports(h).at(-1)).toBe('held');
    // The routes tried from the report of that key are closed as well. An interruption that the flow
    // reports there loses the new reading, which is read once the wait after it is over.
    expect(routes).toEqual([[], [], [], [], []]);
    expect(h.session.gate.pending()).toMatchObject({ state: 'reading', utteranceId: null });
    h.behaviour.gateKey = () => undefined;
    h.press('1');
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(h.tokens()).toEqual([READBACK, NOT_COUNTED, READBACK]);
    h.press('1');
    h.finishReadback();
    h.press('1');
    h.scheduler.advanceBy(GUARD_MS);
    expect(consentCount(h)).toBe(0);
    h.press('1');
    h.press('1');
    expect(consentCount(h)).toBe(1);
  });

  it('[T06] the routes tried through the flow’s view from its started, key, speech and gateKey calls and from a timer show the tracker nothing: it hears only the socket’s messages and the sends the socket accepted', () => {
    const { tracker, observed } = countingTracker();
    const h = harness({ tracker, reportKeys: true, start: false });
    const routes: string[][] = [];
    h.behaviour.started = (session) => routes.push(tryRoutesThroughTheView(session));
    const view = startedView(h);
    h.behaviour.key = (_key, session) => routes.push(tryRoutesThroughTheView(session));
    h.behaviour.speech = (_turn, session) => routes.push(tryRoutesThroughTheView(session));
    h.behaviour.gateKey = (_result, _pending, session) =>
      routes.push(tryRoutesThroughTheView(session));
    openConfirmation(h);
    h.scheduler.schedule(10, () => routes.push(tryRoutesThroughTheView(view)));
    // 5 is reported to the flow, star is left to it, and a final prompt is its speech.
    h.press('5');
    h.press('*');
    h.speak('what is the total');
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);

    expect(routes).toEqual([[], [], [], [], []]);
    expect(h.capture.records().filter((record) => record.event === 'flowFailed')).toEqual([]);
    // The tracker was shown the three messages the socket delivered, and nothing else.
    expect(observed.map((message) => message.type)).toEqual(['dtmf', 'dtmf', 'prompt']);
    // It was told of a send for each text message the socket accepted, and of nothing else.
    expect(tracker.sent().map((sent) => sent.text)).toEqual(h.tokens());
    expect(h.tokens().length).toBeGreaterThan(0);
    expect(consentCount(h)).toBe(0);
  });
});

describe('[T06] call session: the flow’s view of the session', () => {
  it('[T06] every flow method is handed the same frozen view of the session, never the object the relay delivers messages to', () => {
    const h = harness({ reportKeys: true, start: false });
    const handed: [string, FlowSession][] = [];
    const endedWhenHanded: boolean[] = [];
    const note = (step: string, session: FlowSession): void => {
      handed.push([step, session]);
      endedWhenHanded.push(session.ended);
    };
    h.behaviour.started = (session) => {
      note('started', session);
      session.input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    };
    h.behaviour.digitsCollected = (_entry, session) => {
      note('digitsCollected', session);
      session.input.setMode('menu');
    };
    h.behaviour.key = (_key, session) => note('key', session);
    h.behaviour.speech = (_turn, session) => note('speech', session);
    h.behaviour.gateKey = (_result, _pending, session) => note('gateKey', session);
    h.behaviour.consented = (_confirmation, session) => note('consented', session);
    h.behaviour.confirmationEnded = (_confirmation, _reason, session) =>
      note('confirmationEnded', session);
    h.behaviour.ended = (_source, session) => note('ended', session);

    h.session.start();
    h.press('1#');
    h.press('5');
    h.speak('what is the total');
    armedConfirmation(h);
    h.press('1');
    // A second confirmation replaces the first.
    openConfirmation(h);
    openConfirmation(h);
    const beforeTheEnd = handed.length;
    h.session.onClosed('socket');

    expect(new Set(handed.map(([step]) => step))).toEqual(
      new Set([
        'started',
        'digitsCollected',
        'key',
        'speech',
        'gateKey',
        'consented',
        'confirmationEnded',
        'ended',
      ]),
    );
    const views = new Set(handed.map(([, session]) => session));
    expect(views.size).toBe(1);
    const view = handed[0]?.[1];
    if (view === undefined) throw new Error('the flow was not called');
    expect(view).not.toBe(h.session);
    // `ended` is read when asked: false during the call, true from its end.
    expect(endedWhenHanded.slice(0, beforeTheEnd).every((ended) => !ended)).toBe(true);
    expect(endedWhenHanded.slice(beforeTheEnd)).toEqual([true, true]);
    expect(view.ended).toBe(true);

    const members = [
      'end',
      'ended',
      'gate',
      'handle',
      'input',
      'paused',
      'playback',
      'setPaused',
      'speech',
      'turns',
    ];
    expect(Object.keys(view).sort()).toEqual(members);
    expect(Reflect.ownKeys(view).sort()).toEqual(members);
    for (const name of ['onMessage', 'onClosed', 'start']) {
      expect(name in view).toBe(false);
      expect(Reflect.get(view, name)).toBeUndefined();
    }
    expect(Object.getPrototypeOf(view)).toBe(Object.prototype);
    expect(Object.isFrozen(view)).toBe(true);
    const writable = view as unknown as Record<string, unknown>;
    expect(() => {
      writable.onMessage = () => undefined;
    }).toThrow(TypeError);
    expect(() => {
      writable.end = () => undefined;
    }).toThrow(TypeError);
    expect(() => {
      writable.ended = false;
    }).toThrow(TypeError);
    expect(() => {
      writable.gate = h.session.gate;
    }).toThrow(TypeError);
    expect('onMessage' in view).toBe(false);
    // Its parts are the session's own, the views of the gate and the tracker included.
    expect(view.handle).toBe(h.session.handle);
    expect(view.turns).toBe(h.session.turns);
    expect(view.input).toBe(h.session.input);
    expect(view.speech).toBe(h.session.speech);
    expect(view.gate).toBe(h.session.gate);
    expect(view.playback).toBe(h.session.playback);
  });

  it('[T06] the view’s paused, setPaused, end and ended act as the session’s own', () => {
    const h = harness({ start: false });
    const view = startedView(h);
    expect(view.paused()).toBe(false);
    view.setPaused(true);
    expect(h.session.paused()).toBe(true);
    expect(view.paused()).toBe(true);
    view.setPaused(false);
    expect(h.session.paused()).toBe(false);
    expect(h.port.sent).toEqual([
      { type: 'config', session: { interruptible: 'dtmf' } },
      { type: 'config', session: { interruptible: 'any' } },
    ]);
    view.speech.say({ priority: 'answer', render: () => WELCOME });
    view.end();
    view.end();
    h.scheduler.advanceBy(0);
    expect(h.types()).toEqual(['config', 'config', 'text', 'end']);
    expect(view.ended).toBe(false);
    expect(h.session.ended).toBe(false);
    h.session.onClosed('socket');
    expect(view.ended).toBe(true);
    // After the call is over the view changes nothing, as the session would not.
    view.setPaused(true);
    expect(view.paused()).toBe(false);
    expect(h.session.paused()).toBe(false);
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

/** Caller input as the socket brings it; `cutOff` is the tracker reporting the readback cut off. */
type SocketInput = 'interrupt' | 'partial' | 'final' | 'cutOff';

interface WorkedTime {
  readonly name: string;
  /** Each input, at a time in milliseconds after the readback was sent. */
  readonly inputs: readonly (readonly [number, SocketInput])[];
  /** When the readback is read again, in milliseconds after it was first sent. */
  readonly replayAt: number;
}

/** When an interrupted readback is read again, with a quiet window of 1500 ms. */
const WORKED_TIMES: readonly WorkedTime[] = [
  {
    name: 'an interrupt at 1000 and nothing else',
    inputs: [[1_000, 'interrupt']],
    replayAt: 6_000,
  },
  {
    name: 'an interrupt at 1000 and the final prompt at 3500',
    inputs: [
      [1_000, 'interrupt'],
      [3_500, 'final'],
    ],
    replayAt: 5_000,
  },
  { name: 'the final prompt at 1000 only', inputs: [[1_000, 'final']], replayAt: 2_500 },
  {
    name: 'an interrupt at 1000, partial prompts at 1500 and 2000 and the final prompt at 2500',
    inputs: [
      [1_000, 'interrupt'],
      [1_500, 'partial'],
      [2_000, 'partial'],
      [2_500, 'final'],
    ],
    replayAt: 4_000,
  },
  {
    name: 'the final prompt at 1000 and an interrupt at 1200',
    inputs: [
      [1_000, 'final'],
      [1_200, 'interrupt'],
    ],
    replayAt: 6_200,
  },
  {
    name: 'the tracker reporting the readback cut off at 1000',
    inputs: [[1_000, 'cutOff']],
    replayAt: 6_000,
  },
];

/** Delivers one caller input as the socket would, or reports the readback cut off. */
function callerInput(h: Harness, input: SocketInput, readback: UtteranceId): void {
  switch (input) {
    case 'interrupt':
      h.deliver({ type: 'interrupt' });
      return;
    case 'partial':
      h.speak('what is the', false);
      return;
    case 'final':
      h.speak('what is the total');
      return;
    case 'cutOff':
      (h.tracker as ScriptedPlaybackTracker).interrupt(readback);
      return;
  }
}

/** Opens a confirmation and lets its readback be sent. */
function sentReadback(h: Harness): { readonly readback: UtteranceId; readonly sentAt: number } {
  const { utteranceId } = openConfirmation(h);
  if (utteranceId === null) throw new Error('no readback was said');
  expect(h.tokens()).toEqual([READBACK]);
  return { readback: utteranceId, sentAt: h.scheduler.now() };
}

describe('[T06] call session: the replay waits for the end of the caller’s utterance', () => {
  it('[T06] the worked times assume a quiet window of 1500 ms and a hold limit of 5000 ms', () => {
    expect(QUIET_MS).toBe(1_500);
    expect(REPLAY_HOLD_LIMIT_MS).toBe(5_000);
  });

  it.each(WORKED_TIMES)(
    '[T06] $name: nothing is read before $replayAt ms, the readback is read again then, and it is one interrupted readback',
    ({ inputs, replayAt }) => {
      const h = harness();
      const { readback, sentAt } = sentReadback(h);
      for (const [at, input] of inputs) {
        h.scheduler.advanceTo(sentAt + at);
        callerInput(h, input, readback);
        expect(h.session.gate.pending()).toMatchObject({
          state: 'reading',
          utteranceId: null,
          interruptions: 1,
        });
        expect(h.tokens()).toEqual([READBACK]);
      }
      h.scheduler.advanceTo(sentAt + replayAt - 1);
      expect(h.tokens()).toEqual([READBACK]);
      h.scheduler.advanceTo(sentAt + replayAt);
      expect(h.tokens()).toEqual([READBACK, READBACK]);
      const replay = h.session.gate.pending();
      expect(replay).toMatchObject({ state: 'reading', interruptions: 1 });
      expect(replay?.utteranceId).not.toBeNull();
      expect(replay?.utteranceId).not.toBe(readback);
      expect(h.steps()).not.toContain('consented');
      expect(h.steps()).not.toContain('confirmationEnded');
    },
  );

  it.each(WORKED_TIMES)(
    '[T06] $name: a late finish of the lost readback arms nothing during the wait, and only the replay finished plus the guard window arms',
    ({ inputs, replayAt }) => {
      const h = harness();
      const { readback, sentAt } = sentReadback(h);
      for (const [at, input] of inputs) {
        h.scheduler.advanceTo(sentAt + at);
        callerInput(h, input, readback);
      }
      (h.tracker as ScriptedPlaybackTracker).finish(readback);
      h.scheduler.advanceBy(GUARD_MS);
      h.press('1');
      expect(consentCount(h)).toBe(0);
      expect(h.session.gate.pending()).toMatchObject({ state: 'reading', utteranceId: null });
      h.scheduler.advanceTo(sentAt + replayAt - 1);
      h.press('1');
      expect(consentCount(h)).toBe(0);
      h.scheduler.advanceTo(sentAt + replayAt);
      h.press('1');
      h.finishReadback();
      h.scheduler.advanceBy(GUARD_MS - 1);
      h.press('1');
      expect(consentCount(h)).toBe(0);
      expect(keysToFlow(h)).toEqual([]);
      h.scheduler.advanceBy(1);
      expect(h.session.gate.pending()?.state).toBe('armed');
      h.press('1');
      expect(consentCount(h)).toBe(1);
    },
  );

  it('[T06] one utterance reported as an interrupt and later as a final prompt counts once, and nothing is read while the caller speaks', () => {
    const h = harness();
    const { sentAt } = sentReadback(h);
    h.scheduler.advanceTo(sentAt + 1_200);
    h.deliver({ type: 'interrupt' });
    // Later than the quiet window after the interrupt: the caller was still speaking.
    h.scheduler.advanceTo(sentAt + 4_000);
    expect(h.tokens()).toEqual([READBACK]);
    h.speak('what is the total for the coffee');
    expect(h.session.gate.pending()).toMatchObject({ utteranceId: null, interruptions: 1 });
    h.scheduler.advanceTo(sentAt + 4_000 + QUIET_MS - 1);
    expect(h.tokens()).toEqual([READBACK]);
    h.scheduler.advanceBy(1);
    expect(h.tokens()).toEqual([READBACK, READBACK]);
    expect(h.session.gate.pending()).toMatchObject({ state: 'reading', interruptions: 1 });
    h.finishReadback();
    h.scheduler.advanceBy(GUARD_MS);
    // The flow never said it had worked out the utterance, and the replay does not end the hold:
    // a 1 sends nothing, and only one after the question was heard again consents.
    h.press('1');
    expect(consentCount(h)).toBe(0);
    expectOnlyAfterTheNewReading(h);
  });

  it('[T06] three utterances, each an interrupt and then a final prompt, reach the stopped line', () => {
    const h = harness();
    sentReadback(h);
    for (let utterance = 1; utterance <= MAX_INTERRUPTED_READBACKS; utterance += 1) {
      h.scheduler.advanceBy(1_000);
      h.deliver({ type: 'interrupt' });
      h.scheduler.advanceBy(2_000);
      h.speak('what is the total');
      expect(h.session.gate.pending()).toMatchObject({
        utteranceId: null,
        interruptions: utterance,
      });
      h.scheduler.advanceBy(QUIET_MS);
    }
    expect(h.tokens()).toEqual([READBACK, READBACK, READBACK, STOPPED]);
    expect(h.session.gate.pending()).toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: MAX_INTERRUPTED_READBACKS,
    });
    h.deliver({ type: 'interrupt' });
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(h.tokens()).toEqual([READBACK, READBACK, READBACK, STOPPED]);
    expect(h.steps()).not.toContain('confirmationEnded');
  });

  it('[T06] a signal while no readback is in flight is not another interruption; it starts the wait again for its own length', () => {
    const h = harness();
    const { sentAt } = sentReadback(h);
    h.scheduler.advanceTo(sentAt + 1_000);
    h.speak('what is the total');
    h.scheduler.advanceTo(sentAt + 2_000);
    h.deliver({ type: 'interrupt' });
    expect(h.session.gate.pending()?.interruptions).toBe(1);
    h.scheduler.advanceTo(sentAt + 2_000 + REPLAY_HOLD_LIMIT_MS - 1);
    expect(h.tokens()).toEqual([READBACK]);
    h.scheduler.advanceBy(1);
    expect(h.tokens()).toEqual([READBACK, READBACK]);
    expect(h.session.gate.pending()).toMatchObject({ state: 'reading', interruptions: 1 });
  });

  it('[T06] an armed confirmation ignores an interrupt and prompts: it stays armed, nothing is counted and nothing is read again', () => {
    const h = harness();
    armedConfirmation(h);
    h.deliver({ type: 'interrupt' });
    h.speak('yes', false);
    h.speak('yes send it');
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(h.session.gate.pending()).toMatchObject({ state: 'armed', interruptions: 0 });
    expect(h.tokens()).toEqual([READBACK]);
    expect(consentCount(h)).toBe(0);
    // The final prompt holds it until the flow has worked out the words, which this flow never
    // says: a 1 sends nothing, and only one after the question was heard again consents.
    h.press('1');
    expect(consentCount(h)).toBe(0);
    expectOnlyAfterTheNewReading(h);
  });

  it('[T06] while paused an interrupt still waits the hold limit, and a prompt reports nothing, so it neither shortens nor restarts the wait', () => {
    const h = harness();
    h.session.setPaused(true);
    const { sentAt } = sentReadback(h);
    h.scheduler.advanceTo(sentAt + 1_000);
    h.deliver({ type: 'interrupt' });
    h.scheduler.advanceTo(sentAt + 3_500);
    h.speak('remove the coffee', false);
    h.speak('remove the coffee');
    expect(h.session.gate.pending()).toMatchObject({ utteranceId: null, interruptions: 1 });
    h.scheduler.advanceTo(sentAt + 6_000 - 1);
    expect(h.tokens()).toEqual([READBACK]);
    h.scheduler.advanceBy(1);
    expect(h.tokens()).toEqual([READBACK, READBACK]);
    expect(h.steps()).toEqual(['started']);
  });

  it('[T06] the flow’s interrupted passes its signal on to the gate', () => {
    const h = harness();
    const { sentAt } = sentReadback(h);
    // A complete utterance: the readback is read again after the quiet window.
    h.session.gate.interrupted('utteranceEnded');
    h.scheduler.advanceTo(sentAt + QUIET_MS - 1);
    expect(h.tokens()).toEqual([READBACK]);
    h.scheduler.advanceTo(sentAt + QUIET_MS);
    expect(h.tokens()).toEqual([READBACK, READBACK]);

    // The caller may still be speaking: the replay waits for the hold limit.
    const held = harness();
    const { sentAt: heldAt } = sentReadback(held);
    held.session.gate.interrupted('speaking');
    held.scheduler.advanceTo(heldAt + REPLAY_HOLD_LIMIT_MS - 1);
    expect(held.tokens()).toEqual([READBACK]);
    held.scheduler.advanceTo(heldAt + REPLAY_HOLD_LIMIT_MS);
    expect(held.tokens()).toEqual([READBACK, READBACK]);
  });

  it('[T06] seeded random walks of keys, prompts, interrupts, playback reports and time: consent only ever comes from a 1 while armed', () => {
    const waits = [0, 1, GUARD_MS - 1, GUARD_MS, QUIET_MS, REPLAY_HOLD_LIMIT_MS];
    const keys = ['1', '1', '1', '2', '7', '3', '#', '*'] as const;
    let consented = 0;
    for (let seed = 1; seed <= 25; seed += 1) {
      const random = seeded(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
      const h = harness();
      const scripted = h.tracker as ScriptedPlaybackTracker;
      openConfirmation(h);
      for (let step = 0; step < 200; step += 1) {
        const roll = random();
        if (roll < 0.3) {
          const key = pick(keys);
          const before = h.session.gate.pending();
          const count = consentCount(h);
          h.press(key);
          if (consentCount(h) > count) {
            consented += 1;
            expect(before?.state).toBe('armed');
            expect(key).toBe('1');
          }
        } else if (roll < 0.4) {
          h.deliver({ type: 'interrupt' });
        } else if (roll < 0.5) {
          h.speak('what is the total', random() < 0.5);
        } else if (roll < 0.7) {
          h.scheduler.advanceBy(pick(waits));
        } else if (roll < 0.85) {
          const inFlight = h.session.gate.pending()?.utteranceId ?? null;
          if (inFlight !== null) h.finishReadback();
        } else if (roll < 0.9) {
          const last = scripted.lastSent();
          if (last !== null) scripted.interrupt(last.id);
        } else if (h.session.gate.pending() === null) {
          openConfirmation(h);
        }
      }
    }
    // The walks did consent, so the check above was exercised.
    expect(consented).toBeGreaterThan(0);
  });
});

describe('[F03] call session: a line for each utterance sent', () => {
  const OUTCOME = 'The coffee was removed.';

  it('[F03] each utterance sent gives one speechSent line; readbacks, the uncertain line and the stopped line are marked as the gate’s', () => {
    const h = harness({ tracker: 'fail-closed' });
    h.session.speech.say({ priority: 'answer', render: () => WELCOME });
    h.scheduler.advanceBy(0);
    openConfirmation(h);
    // The tracker cannot tell whether the readback finished: the caller is told, and it is read
    // again.
    h.press('1');
    h.scheduler.advanceBy(0);
    for (let utterance = 0; utterance < MAX_INTERRUPTED_READBACKS; utterance += 1) {
      h.speak('what is the total');
      h.scheduler.advanceBy(QUIET_MS);
    }
    h.session.speech.say({ priority: 'outcome', render: () => OUTCOME });
    h.scheduler.advanceBy(0);

    const texts = h.tokens();
    expect(texts).toEqual([
      WELCOME,
      READBACK,
      UNCERTAIN,
      READBACK,
      READBACK,
      READBACK,
      STOPPED,
      OUTCOME,
    ]);
    const lines = h.capture.records().filter((record) => record.event === 'speechSent');
    expect(lines).toHaveLength(texts.length);
    expect(lines.map((record) => record.gate)).toEqual(
      texts.map((text) => [READBACK, UNCERTAIN, STOPPED].includes(text)),
    );
    expect(lines.map((record) => record.priority)).toEqual([
      'answer',
      'answer',
      'answer',
      'answer',
      'answer',
      'answer',
      'answer',
      'outcome',
    ]);
    expect(new Set(lines.map((record) => record.sentId)).size).toBe(lines.length);
    for (const record of lines) {
      expect(record.sentId).toMatch(/^u[a-z]+$/);
      expect(Object.keys(record).sort()).toEqual([
        'call',
        'event',
        'gate',
        'level',
        'msg',
        'priority',
        'sentId',
        'time',
      ]);
    }
    const written = h.capture.lines.join('');
    for (const text of new Set(texts)) expect(written).not.toContain(text);
  });

  it('[F03] the line of a sent readback names the utterance the tracker was told of', () => {
    const h = harness();
    const { utteranceId } = openConfirmation(h);
    const scripted = h.tracker as ScriptedPlaybackTracker;
    expect(scripted.sent().map((sent) => sent.id)).toEqual([utteranceId]);
    expect(h.capture.records().filter((record) => record.event === 'speechSent')).toMatchObject([
      { sentId: utteranceId, priority: 'answer', gate: true },
    ]);
    // Speech the flow says is not the gate's.
    h.session.speech.say({
      priority: 'answer',
      render: () => 'Your total is nine hundred rupees.',
    });
    h.scheduler.advanceBy(0);
    expect(h.capture.records().filter((record) => record.event === 'speechSent')).toMatchObject([
      { sentId: utteranceId, gate: true },
      { sentId: scripted.lastSent()?.id, gate: false },
    ]);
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

/** A final prompt the flow is handed as a turn; returns that turn, still current. */
function heardTurn(h: Harness): Turn {
  h.speak('what is the price of rice');
  const call = h.calls.at(-1);
  if (call?.step !== 'speech') throw new Error('the flow was not handed the speech');
  expect(call.turn.turn.isCurrent()).toBe(true);
  return call.turn.turn;
}

/** The turn was invalidated as new input: it is not current, cannot act, and its signal aborted. */
function expectInvalidatedByKey(h: Harness, turn: Turn): void {
  expect(turn.isCurrent()).toBe(false);
  let ran = false;
  expect(
    turn.act(() => {
      ran = true;
      h.session.speech.say({ priority: 'answer', render: () => 'stale' });
    }),
  ).toBe(false);
  expect(ran).toBe(false);
  expect(turn.signal.aborted).toBe(true);
  expect(turn.signal.reason).toMatchObject({ message: 'The turn was invalidated: newInput.' });
  h.scheduler.advanceBy(0);
  expect(h.tokens()).not.toContain('stale');
}

describe('[T12] call session: a key is new caller input', () => {
  it('[T12] a key that goes to the flow’s key invalidates the live turn before the flow sees the key', () => {
    const h = harness();
    const turn = heardTurn(h);
    const currentWhenKeyed: boolean[] = [];
    h.behaviour.key = () => currentWhenKeyed.push(turn.isCurrent());
    h.press('5');
    expect(keysToFlow(h)).toEqual(['5']);
    expect(currentWhenKeyed).toEqual([false]);
    expectInvalidatedByKey(h, turn);
    expect(h.session.turns.current()).toBeNull();
  });

  it.each([
    { name: 'a 1 while the readback plays', armed: false, key: '1', result: 'discarded' },
    { name: 'a 7 while the readback plays', armed: false, key: '7', result: 'discarded' },
    { name: 'a 2 while the readback plays', armed: false, key: '2', result: 'cancelled' },
    { name: 'a 4 while armed', armed: true, key: '4', result: 'ignored' },
    { name: 'a 7 while armed', armed: true, key: '7', result: 'repeating' },
    { name: 'a 2 while armed', armed: true, key: '2', result: 'cancelled' },
    { name: 'a 1 while armed', armed: true, key: '1', result: 'consented' },
  ] as const)(
    '[T12] a key the gate consumes invalidates the live turn before the gate is asked: $name',
    ({ armed, key, result }) => {
      const h = harness({ reportKeys: true });
      const turn = heardTurn(h);
      if (armed) armedConfirmation(h);
      else openConfirmation(h);
      // Every reading of the clock while the key is handled, the gate's own included.
      const currentWhenClockRead: boolean[] = [];
      h.clockHook.current = () => currentWhenClockRead.push(turn.isCurrent());
      const currentInFlow: boolean[] = [];
      h.behaviour.gateKey = () => currentInFlow.push(turn.isCurrent());
      h.behaviour.consented = () => currentInFlow.push(turn.isCurrent());
      h.behaviour.confirmationEnded = () => currentInFlow.push(turn.isCurrent());
      h.press(key);
      h.clockHook.current = null;
      expect(reports(h)).toEqual([result]);
      expect(keysToFlow(h)).toEqual([]);
      expect(currentWhenClockRead.length).toBeGreaterThan(0);
      expect(currentWhenClockRead.every((current) => !current)).toBe(true);
      expect(currentInFlow.length).toBeGreaterThan(0);
      expect(currentInFlow.every((current) => !current)).toBe(true);
      expectInvalidatedByKey(h, turn);
    },
  );

  it('[T12] a key taken by a digit entry invalidates the live turn', () => {
    const h = harness({ start: false });
    h.behaviour.started = (session) => {
      session.input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    };
    h.session.start();
    const turn = heardTurn(h);
    h.press('1');
    expect(keysToFlow(h)).toEqual([]);
    expect(h.steps()).not.toContain('digitsCollected');
    expectInvalidatedByKey(h, turn);
    // The 1 stays in the entry: 2 and # complete it as 12.
    h.press('2#');
    expect(h.calls.at(-1)).toMatchObject({
      step: 'digitsCollected',
      entry: { mode: 'quantityDigits', digits: '12' },
    });
  });

  it('[T12] a key the gate fails on still invalidates the live turn, and goes nowhere else', () => {
    const h = harness({ reportKeys: true });
    const turn = heardTurn(h);
    openConfirmation(h);
    h.clockHook.current = () => {
      throw new Error('the clock failed');
    };
    h.press('1');
    h.clockHook.current = null;
    expect(h.capture.records()).toContainEqual(expect.objectContaining({ event: 'gateFailed' }));
    expect(keysToFlow(h)).toEqual([]);
    expect(reports(h)).toEqual([]);
    expect(h.steps()).not.toContain('consented');
    expectInvalidatedByKey(h, turn);
  });

  it('[T12] with no live turn a key invalidates nothing and goes to the flow; the next final prompt starts a current turn', () => {
    const h = harness();
    expect(h.session.turns.current()).toBeNull();
    h.press('5');
    expect(keysToFlow(h)).toEqual(['5']);
    expect(h.session.turns.current()).toBeNull();
    // The next final prompt starts a turn that is current.
    const turn = heardTurn(h);
    expect(turn.isCurrent()).toBe(true);
  });
});

describe('[T06] call session: a final prompt holds the pending confirmation until the flow has worked it out', () => {
  it('[T06] armed, a 1 between the final prompt and the flow’s understood is held: nothing is sent, the question is read again, and only a 1 after that reading consents, once', () => {
    const h = harness({ reportKeys: true });
    const opened = armedConfirmation(h);
    const turn = heardTurn(h);
    h.press('1');
    expect(reports(h)).toEqual(['held']);
    expect(consentCount(h)).toBe(0);
    expect(h.steps()).not.toContain('confirmationEnded');
    expect(h.calls.at(-1)).toMatchObject({
      step: 'gateKey',
      result: 'held',
      pending: { id: opened.id, state: 'reading' },
    });
    // The key made the turn stale: the flow's late understood for it changes nothing.
    expect(turn.isCurrent()).toBe(false);
    h.session.gate.understood(turn);
    expectOnlyAfterTheNewReading(h);
    expect(reports(h)).toEqual(['held', 'discarded', 'discarded', 'discarded', 'consented']);
  });

  it('[T06] the gate hears of the turn before the flow’s speech, and the same turn: a flow that calls understood from its speech ends the hold, so the next 1 consents', () => {
    const h = harness({ reportKeys: true });
    h.behaviour.speech = (turn, session) => {
      session.gate.understood(turn.turn);
    };
    armedConfirmation(h);
    h.speak('what is the total');
    h.press('1');
    expect(reports(h)).toEqual(['consented']);
    expect(consentCount(h)).toBe(1);

    // Over the readback as well: the hold is gone before the replay arms.
    const over = harness({ reportKeys: true });
    over.behaviour.speech = (turn, session) => {
      session.gate.understood(turn.turn);
    };
    openConfirmation(over);
    over.speak('what is the total');
    over.scheduler.advanceBy(QUIET_MS);
    over.finishReadback();
    over.scheduler.advanceBy(GUARD_MS);
    over.press('1');
    expect(reports(over)).toEqual(['consented']);
  });

  it('[T06] the flow ends the hold later, from its turn while it is current: the next 1 consents', () => {
    const h = harness({ reportKeys: true });
    armedConfirmation(h);
    const turn = heardTurn(h);
    h.scheduler.advanceBy(1_000);
    expect(turn.act(() => h.session.gate.understood(turn))).toBe(true);
    h.press('1');
    expect(reports(h)).toEqual(['consented']);
  });

  it('[T06] understood for a turn that an interrupt or a later prompt made stale ends nothing: the first 1 is held', () => {
    const interrupted = harness({ reportKeys: true });
    armedConfirmation(interrupted);
    const first = heardTurn(interrupted);
    interrupted.deliver({ type: 'interrupt' });
    expect(first.isCurrent()).toBe(false);
    interrupted.session.gate.understood(first);
    interrupted.press('1');
    expect(reports(interrupted)).toEqual(['held']);
    expect(consentCount(interrupted)).toBe(0);

    // The later prompt's turn holds now: only understood with it ends the hold.
    const later = harness({ reportKeys: true });
    armedConfirmation(later);
    const older = heardTurn(later);
    const newer = heardTurn(later);
    later.session.gate.understood(older);
    later.press('1');
    expect(reports(later)).toEqual(['held']);
    // The question is read again for that 1, and heard; then the caller says something more.
    later.finishReadback();
    later.scheduler.advanceBy(GUARD_MS);
    const latest = heardTurn(later);
    later.session.gate.understood(newer);
    later.session.gate.understood(latest);
    later.press('1');
    expect(reports(later)).toEqual(['held', 'consented']);
  });

  it('[T06] a partial prompt and an interrupt message hold nothing: armed, a 1 while the caller is still speaking consents', () => {
    for (const input of ['partial', 'interrupt'] as const) {
      const h = harness({ reportKeys: true });
      armedConfirmation(h);
      if (input === 'partial') h.speak('remove the', false);
      else h.deliver({ type: 'interrupt' });
      expect(h.steps()).not.toContain('speech');
      h.press('1');
      expect(reports(h)).toEqual(['consented']);
      expect(consentCount(h)).toBe(1);
    }
  });

  it('[T06] while paused a final prompt is dropped and holds nothing', () => {
    const h = harness({ reportKeys: true });
    h.session.setPaused(true);
    // Opened while paused, as a flow may: pausing ended nothing, since nothing was pending.
    armedConfirmation(h);
    h.speak('yes send it');
    expect(h.steps()).not.toContain('speech');
    h.press('1');
    expect(reports(h)).toEqual(['consented']);
    expect(consentCount(h)).toBe(1);
  });

  it('[T06] a final prompt with nothing pending holds nothing: a confirmation the flow opens from that speech is not held', () => {
    const h = harness({ reportKeys: true });
    h.behaviour.speech = (_turn, session) => {
      session.gate.begin(h.request());
    };
    h.speak('remove the coffee');
    h.finishReadback();
    h.scheduler.advanceBy(GUARD_MS);
    expect(h.session.gate.pending()?.state).toBe('armed');
    h.press('1');
    expect(reports(h)).toEqual(['consented']);
  });

  it('[T06] a held 1 reaches neither the flow’s key nor, without a key report, the flow at all, and sends nothing; the caller hears the question again, and a 1 after that consents', () => {
    const quiet = harness();
    armedConfirmation(quiet);
    heardTurn(quiet);
    quiet.press('1');
    expect(quiet.steps()).toEqual(['started', 'speech']);
    expect(keysToFlow(quiet)).toEqual([]);
    expectOnlyAfterTheNewReading(quiet);
    expect(consentCount(quiet)).toBe(1);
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

/* ------------------------------------------------------------------------------------------ *
 * What a flow may ask for one line: a feed-loss notice that takes the place of one waiting
 * ------------------------------------------------------------------------------------------ */

/** The one option of a flow's line. */
const REPLACES: FlowSayOptions = { replaces: 'feedLoss' };

/** A line of the flow at a priority. */
const lineAt = (priority: SpeechPriority, words: string): Utterance => ({
  priority,
  render: () => words,
});

/** Platform errors in a row, as many as give the session's own feed-loss notice. */
function errorsInARow(h: Harness): void {
  for (let count = 0; count < ERRORS_FOR_FEED_LOSS; count += 1) h.deliver({ type: 'error' });
}

/** Whether each line the socket took was the consent gate's, in order, as the queue logged it. */
const sentAsGate = (h: Harness): unknown[] =>
  h.capture
    .records()
    .filter((record) => record.event === 'speechSent')
    .map((record) => record.gate);

describe('[F08] call session: a feed-loss notice of the flow', () => {
  it('[F08] a feed-loss notice of the flow takes the place of one still waiting that was queued the same way; the other lines waiting are said, and the notice before an answer', () => {
    const h = harness({ start: false });
    const { speech } = startedView(h);
    speech.say(lineAt('answer', 'an answer'));
    speech.say(lineAt('safety', 'another safety line'));
    speech.say(lineAt('safety', 'the first notice'), REPLACES);
    speech.say(lineAt('safety', 'the second notice'), REPLACES);
    speech.say(lineAt('safety', 'the third notice'), REPLACES);
    expect(speech.waiting()).toBe(3);
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual(['another safety line', 'the third notice', 'an answer']);
  });

  it('[F08] it takes the place of the session’s own notice after platform errors in a row, and the session’s own takes its place: one is said, the later', () => {
    const after = harness({ start: false });
    const flow = startedView(after);
    errorsInARow(after);
    flow.speech.say(lineAt('safety', 'the notice of the flow'), REPLACES);
    after.scheduler.advanceBy(0);
    expect(after.tokens()).toEqual(['the notice of the flow']);

    const before = harness({ start: false });
    startedView(before).speech.say(lineAt('safety', 'the notice of the flow'), REPLACES);
    errorsInARow(before);
    before.scheduler.advanceBy(0);
    expect(before.tokens()).toEqual([FEED_LOSS]);
  });

  it('[F08] a copy of a notice queued again after a platform error gives way to a later one, whichever of the two was the flow’s', () => {
    // The flow's, sent, queued again after an error, then a later one of the flow's.
    const own = harness({ start: false });
    const view = startedView(own);
    view.speech.say(lineAt('safety', 'the first notice'), REPLACES);
    own.scheduler.advanceBy(0);
    own.deliver({ type: 'error' });
    expect(view.speech.waiting(), 'the copy waits').toBe(1);
    view.speech.say(lineAt('safety', 'the second notice'), REPLACES);
    own.scheduler.advanceBy(0);
    expect(own.tokens()).toEqual(['the first notice', 'the second notice']);

    // The flow's, sent, queued again after the first error, then the session's after the third.
    const then = harness({ start: false });
    startedView(then).speech.say(lineAt('safety', 'the notice of the flow'), REPLACES);
    then.scheduler.advanceBy(0);
    errorsInARow(then);
    then.scheduler.advanceBy(0);
    expect(then.tokens()).toEqual(['the notice of the flow', FEED_LOSS]);

    // The session's, sent, queued again after the next error, then one of the flow's.
    const first = harness({ start: false });
    const later = startedView(first);
    errorsInARow(first);
    first.scheduler.advanceBy(0);
    first.deliver({ type: 'error' });
    expect(later.speech.waiting(), 'the copy waits').toBe(1);
    later.speech.say(lineAt('safety', 'the notice of the flow'), REPLACES);
    first.scheduler.advanceBy(0);
    expect(first.tokens()).toEqual([FEED_LOSS, 'the notice of the flow']);
  });

  it('[F08] a notice already said is not taken back, and keeps no later one from being said', () => {
    const h = harness({ start: false });
    const { speech } = startedView(h);
    speech.say(lineAt('safety', 'the first notice'), REPLACES);
    h.scheduler.advanceBy(0);
    speech.say(lineAt('safety', 'the second notice'), REPLACES);
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual(['the first notice', 'the second notice']);
  });

  for (const priority of ['outcome', 'answer', 'alert'] as const) {
    it(`[F08] at the ${priority} priority the option does nothing: the line takes the place of no notice, no later notice takes its place, and every line is said`, () => {
      const h = harness({ start: false });
      const { speech } = startedView(h);
      speech.say(lineAt('safety', 'the notice of the flow'), REPLACES);
      speech.say(lineAt(priority, 'one line'), REPLACES);
      speech.say(lineAt(priority, 'another line'), REPLACES);
      h.scheduler.advanceBy(0);
      expect(h.tokens()).toEqual(['the notice of the flow', 'one line', 'another line']);

      const later = harness({ start: false });
      const view = startedView(later);
      view.speech.say(lineAt(priority, 'one line'), REPLACES);
      errorsInARow(later);
      view.speech.say(lineAt('safety', 'the notice of the flow'), REPLACES);
      later.scheduler.advanceBy(0);
      expect(later.tokens()).toEqual(['the notice of the flow', 'one line']);
    });
  }

  it('[F08] without the option a safety line takes the place of nothing, and nothing takes its place', () => {
    const h = harness({ start: false });
    const { speech } = startedView(h);
    speech.say(lineAt('safety', 'a notice'), REPLACES);
    speech.say(lineAt('safety', 'no options'));
    speech.say(lineAt('safety', 'empty options'), {});
    speech.say(lineAt('safety', 'another value'), {
      replaces: 'something else',
    } as unknown as FlowSayOptions);
    expect(speech.waiting()).toBe(4);
    errorsInARow(h);
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual(['no options', 'empty options', 'another value', FEED_LOSS]);
  });
});

describe('[T06] call session: nothing in the options of a flow’s line reaches the consent gate', () => {
  /** Everything else an object handed as the options might hold. */
  const EXTRAS: readonly (readonly [string, Record<string, unknown>])[] = [
    ['gate', { gate: true }],
    ['another replaceKey', { replaceKey: 'readback' }],
    ['the replaceKey of the notice', { replaceKey: 'feedLoss' }],
    ['a copy', { copy: true, replays: 9 }],
    ['all of them', { gate: true, replaceKey: 'readback', coalesceKey: 'x', copy: true }],
  ];
  const odd = (extra: Record<string, unknown>): FlowSayOptions => extra;

  for (const [name, extra] of EXTRAS) {
    it(`[T06] options that hold ${name}: the line is said as without it, at every priority, in its place, and is no line of the gate’s; an answer is still the last answer, and is queued again after a platform error`, () => {
      const h = harness({ start: false });
      const { speech } = startedView(h);
      for (const priority of SPEECH_PRIORITIES) {
        speech.say(lineAt(priority, `${priority} one`), odd(extra));
        speech.say(lineAt(priority, `${priority} two`), odd(extra));
      }
      h.scheduler.advanceBy(0);
      const each = SPEECH_PRIORITIES.flatMap((priority) => [`${priority} one`, `${priority} two`]);
      expect(h.tokens()).toEqual(each);
      expect(sentAsGate(h)).toEqual(each.map(() => false));

      // A line of the gate's is neither the last answer nor queued again after an error.
      expect(speech.repeat()).not.toBeNull();
      h.scheduler.advanceBy(0);
      expect(h.tokens().slice(each.length)).toEqual(['answer two']);
      h.deliver({ type: 'error' });
      h.scheduler.advanceBy(0);
      expect(h.tokens().slice(each.length)).toEqual(['answer two', 'answer two']);
    });

    it(`[T06] options that ask to replace the notice and hold ${name} beside it: the notice replaces as ever, and is no line of the gate’s`, () => {
      const h = harness({ start: false });
      const { speech } = startedView(h);
      speech.say(lineAt('safety', 'the first notice'), odd({ ...REPLACES, ...extra }));
      speech.say(lineAt('safety', 'the second notice'), odd({ ...REPLACES, ...extra }));
      h.scheduler.advanceBy(0);
      h.deliver({ type: 'error' });
      h.scheduler.advanceBy(0);
      expect(h.tokens()).toEqual(['the second notice', 'the second notice']);
      expect(sentAsGate(h)).toEqual([false, false]);
    });
  }

  it('[T06] the session reads nothing of the options but `replaces`, at every priority', () => {
    const h = harness({ start: false });
    const { speech } = startedView(h);
    const read = new Set<string | symbol>();
    const watched = new Proxy<Record<string, unknown>>(
      { ...REPLACES, gate: true, replaceKey: 'readback' },
      {
        get(target, name) {
          read.add(name);
          return Reflect.get(target, name) as unknown;
        },
        has(target, name) {
          read.add(name);
          return Reflect.has(target, name);
        },
        ownKeys(target) {
          read.add('every key');
          return Reflect.ownKeys(target);
        },
      },
    );
    for (const priority of SPEECH_PRIORITIES) speech.say(lineAt(priority, priority), odd(watched));
    h.scheduler.advanceBy(0);
    expect([...read]).toEqual(['replaces']);
    expect(h.tokens()).toEqual([...SPEECH_PRIORITIES]);
  });

  const SUBJECTS: readonly (readonly [string, ConfirmationSubject])[] = [
    ['a draft', { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') }],
    ['a withdrawal', { kind: 'withdrawal', requestId: RequestIdSchema.parse('request-a') }],
  ];
  for (const [name, subject] of SUBJECTS) {
    it(`[T06] a pending confirmation of ${name}: lines with such options leave its reading where it waits, and the reading’s own words said by the flow, heard to the end, arm nothing: 1 gives no consent until the gate’s own reading was heard`, () => {
      const h = harness({ start: false });
      const { speech } = startedView(h);
      const tracker = h.tracker as ScriptedPlaybackTracker;
      const opened = h.session.gate.begin(h.request({ subject }));
      const options = odd({ ...REPLACES, gate: true, replaceKey: 'readback' });
      // Queued while the reading waits: the same words, at each priority but the optional alert.
      const ids = (['safety', 'outcome', 'answer'] as const).map((priority) =>
        speech.say(lineAt(priority, READBACK), options),
      );
      h.scheduler.advanceBy(0);
      expect(h.tokens()).toEqual([READBACK, READBACK, READBACK, READBACK]);
      expect(sentAsGate(h), 'the gate’s own, before the answer queued after it').toEqual([
        false,
        false,
        true,
        false,
      ]);
      const pending = (): Confirmation | null => h.session.gate.pending();
      const reading = pending()?.utteranceId ?? null;
      expect(reading).not.toBeNull();
      expect(ids).not.toContain(reading);

      for (const id of ids) tracker.finish(id);
      h.scheduler.advanceBy(GUARD_MS);
      expect(pending()).toMatchObject({ id: opened.id, state: 'reading', interruptions: 0 });
      h.press('1');
      expect(consentCount(h)).toBe(0);
      expect(h.steps()).not.toContain('confirmationEnded');

      // The reading itself still arms it, and one key consents once.
      h.finishReadback();
      h.scheduler.advanceBy(GUARD_MS);
      expect(pending()).toMatchObject({ id: opened.id, state: 'armed' });
      speech.say(lineAt('safety', 'a notice'), options);
      h.scheduler.advanceBy(0);
      expect(consentCount(h)).toBe(0);
      expect(pending()).toMatchObject({ id: opened.id, state: 'armed' });
      h.press('1');
      expect(consentCount(h)).toBe(1);
    });
  }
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

  it('[F05] the flow sees the gate without its key, without heard and without the end-of-call control', () => {
    const h = harness();
    expect(Object.keys(h.session.gate).sort()).toEqual([
      'begin',
      'end',
      'interrupted',
      'pending',
      'understood',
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

  it('[T15] the check after each test fails on one key logged through the session’s logger', () => {
    const h = harness();
    h.press('1');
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

  it('[T15] the check removes nothing beyond the logger’s own numbers, so it fails a count on the line about messages dropped before the start like any other number', () => {
    const h = harness();
    // The line as the session writes it, with no count, passes.
    h.capture.clear();
    h.logger.warn({ event: 'earlyMessagesDropped' }, 'messages were dropped');
    expectNoKeypadCharacter(h.capture);
    for (const count of [1, 4, 999]) {
      h.capture.clear();
      h.logger.warn({ event: 'earlyMessagesDropped', count }, 'messages were dropped');
      expect(h.capture.lines.join('')).toContain(`"count":${count}`);
      expect(() => {
        expectNoKeypadCharacter(h.capture);
      }).toThrow();
    }
    for (const fields of [
      { event: 'relayError', count: 4 },
      { event: 'earlyMessagesDropped', count: '4' },
      { event: 'earlyMessagesDropped', count: 4, total: 4 },
      { event: 'earlyMessagesDropped', count: 0 },
      { event: 'earlyMessagesDropped', count: -1 },
      { event: 'earlyMessagesDropped', count: 1.5 },
    ]) {
      h.capture.clear();
      h.logger.warn(fields, 'a line with a number');
      expect(() => {
        expectNoKeypadCharacter(h.capture);
      }).toThrow();
    }
    // A count of four digits. The logger would write such a number as removed, so the line is
    // written to the capture directly, as a destination receives it.
    h.capture.clear();
    h.capture.destination.write(
      `${JSON.stringify({
        level: 40,
        time: 1,
        event: 'earlyMessagesDropped',
        count: 1000,
        msg: 'messages were dropped',
      })}\n`,
    );
    expect(() => {
      expectNoKeypadCharacter(h.capture);
    }).toThrow();
    h.capture.clear();
  });
});

describe('[T06] call session: telling the flow what the gate did with a key', () => {
  const lastReport = (h: Harness): Extract<FlowCall, { step: 'gateKey' }> => {
    const report = h.calls.findLast((call) => call.step === 'gateKey');
    if (report === undefined) throw new Error('no key was reported');
    return report;
  };

  it('[T06] a flow without a key report is never told, and the keys the gate consumes while reading neither reach it nor end the confirmation, except 2, which cancels it', () => {
    const h = harness();
    openConfirmation(h);
    h.press('173#0');
    expect(h.steps()).toEqual(['started']);
    expect(h.session.gate.pending()?.state).toBe('reading');
    h.press('2');
    expect(h.steps()).toEqual(['started', 'confirmationEnded']);
    expect(h.calls.at(-1)).toMatchObject({ step: 'confirmationEnded', reason: 'cancelled' });
    expect(h.session.gate.pending()).toBeNull();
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

  it('[T06] a report is never consent: while reading, a flow that answers a reported 1 through its views has no key to offer and sends nothing', () => {
    const h = harness({ reportKeys: true });
    const routes: string[][] = [];
    h.behaviour.gateKey = (_result, _pending, session) =>
      routes.push(tryRoutesThroughTheView(session));
    openConfirmation(h);
    h.press('1');
    expect(reports(h)).toEqual(['discarded']);
    expect(routes).toEqual([[]]);
    expect(h.steps()).not.toContain('consented');
    expect(h.session.gate.pending()?.state).toBe('reading');
  });

  it('[T06] a report is never consent: while armed, a flow that answers a reported key through its views sends nothing, and a fresh 1 from the socket consents once', () => {
    const h = harness({ reportKeys: true });
    const routes: string[][] = [];
    h.behaviour.gateKey = (result, _pending, session) => {
      if (result === 'ignored') routes.push(tryRoutesThroughTheView(session));
    };
    armedConfirmation(h);
    h.press('4');
    h.press('#');
    expect(reports(h)).toEqual(['ignored', 'ignored']);
    expect(routes).toEqual([[], []]);
    expect(h.steps()).not.toContain('consented');
    expect(h.session.gate.pending()).toMatchObject({ state: 'armed', interruptions: 0 });
    h.press('1');
    expect(reports(h)).toEqual(['ignored', 'ignored', 'consented']);
    expect(consentCount(h)).toBe(1);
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

/* ------------------------------------------------------------------------------------------ *
 * A partial code cleared after its idle time
 * ------------------------------------------------------------------------------------------ */

/** The code entry's idle time in these tests, as configured by default. */
const CODE_IDLE_MS = 10_000;

/** A code entry as the staffed path collects one: six digits, cleared after the idle time. */
const CODE_ENTRY = { mode: 'codeDigits', length: 6, idleClearMs: CODE_IDLE_MS } as const;

/** The prompt a flow says for the code entry, and again when a partial code was cleared. */
const CODE_PROMPT = 'Enter the code shown on the register.';

type ClearStep =
  | 'started'
  | 'key'
  | 'digitsCollected'
  | 'digitsCleared'
  | 'speech'
  | 'consented'
  | 'confirmationEnded'
  | 'ended';

/** One call of the flow, with the view of the session it was handed. */
interface ClearFlowCall {
  readonly step: ClearStep;
  readonly view: FlowSession;
  /** The digits of a completed entry. */
  readonly digits?: string;
}

/** What the flow does besides recording each call. Set by each test. */
interface ClearBehaviour {
  digitsCleared?: (session: FlowSession) => void;
  speech?: (turn: SpeechTurn, session: FlowSession) => void;
}

interface ClearHarness {
  readonly session: CallSession;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
  readonly calls: ClearFlowCall[];
  readonly behaviour: ClearBehaviour;
  /** The deepest the flow was ever entered: 1 means never while already running. */
  readonly maxDepth: () => number;
  readonly steps: () => ClearStep[];
  readonly clears: () => number;
  /** The digits of every completed entry the flow was handed, in order. */
  readonly collected: () => string[];
  readonly tokens: () => string[];
  readonly press: (keys: string) => void;
  readonly speak: (text: string) => void;
}

interface ClearHarnessOptions {
  /** False builds a flow without `digitsCleared`. */
  readonly withClears?: boolean;
  /** The flow's start; by default it collects `CODE_ENTRY`. */
  readonly started?: (session: FlowSession) => void;
}

/** A started call whose flow collects a code from its start and records every call it gets. */
function clearHarness(options: ClearHarnessOptions = {}): ClearHarness {
  const scheduler = createFakeScheduler(1_000_000);
  const port = fakePort();
  const capture = createLineCapture();
  // Every line of the test is checked for keypad characters after it.
  capturesOfThisTest.push(capture);
  const handle = CallHandleSchema.parse('callhandle');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const calls: ClearFlowCall[] = [];
  const behaviour: ClearBehaviour = {};
  const started =
    options.started ??
    ((session: FlowSession): void => {
      session.input.collect(CODE_ENTRY);
    });
  let depth = 0;
  let deepest = 0;

  const enter = (record: ClearFlowCall, then?: () => void): void => {
    depth += 1;
    deepest = Math.max(deepest, depth);
    try {
      calls.push(record);
      then?.();
    } finally {
      depth -= 1;
    }
  };

  const clearReports: Pick<CallFlow, 'digitsCleared'> =
    options.withClears === false
      ? {}
      : {
          digitsCleared: (view) =>
            enter({ step: 'digitsCleared', view }, () => behaviour.digitsCleared?.(view)),
        };

  const flow: CallFlow = {
    ...clearReports,
    prompts: {
      consentUncertain: () => UNCERTAIN,
      answerNotCounted: () => NOT_COUNTED,
      answerTooEarly: () => TOO_EARLY,
      readbackStopped: () => STOPPED,
      feedLoss: () => FEED_LOSS,
    },
    started: (view) => enter({ step: 'started', view }, () => started(view)),
    key: (_key, view) => enter({ step: 'key', view }),
    digitsCollected: (entry, view) =>
      enter({ step: 'digitsCollected', view, digits: entry.digits }),
    speech: (turn, view) => enter({ step: 'speech', view }, () => behaviour.speech?.(turn, view)),
    consented: (_confirmation, view) => enter({ step: 'consented', view }),
    confirmationEnded: (_confirmation, _reason, view) => enter({ step: 'confirmationEnded', view }),
    ended: (_source, view) => enter({ step: 'ended', view }),
  };

  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'f'.repeat(32)) },
    port,
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: { consentGuardMs: GUARD_MS, alertQuietMs: QUIET_MS, coalesceMs: COALESCE_MS },
    tracker: createScriptedPlaybackTracker(),
    flow,
  });

  const deliver = (wire: Record<string, unknown>): void => {
    const message = relayMessages.parseInbound(JSON.stringify(wire));
    if (message.type === 'setup') throw new Error('not a call message');
    session.onMessage(message);
  };

  const h: ClearHarness = {
    session,
    scheduler,
    capture,
    calls,
    behaviour,
    maxDepth: () => deepest,
    steps: () => calls.map((call) => call.step),
    clears: () => calls.filter((call) => call.step === 'digitsCleared').length,
    collected: () => calls.flatMap((call) => (call.digits === undefined ? [] : [call.digits])),
    tokens: () => port.sent.flatMap((message) => (message.type === 'text' ? [message.token] : [])),
    press(keys) {
      for (const key of keys) deliver({ type: 'dtmf', digit: key });
    },
    speak(text) {
      deliver({ type: 'prompt', voicePrompt: text, last: true });
    },
  };
  session.start();
  return h;
}

const flowFailures = (h: ClearHarness): unknown[] =>
  h.capture.records().filter((record) => record.event === 'flowFailed');

describe('[F01] call session: a partial code cleared after its idle time', () => {
  it.each([1, 2, 3, 4, 5])(
    '[F01] a partial code of %i digits left without another digit reaches the flow’s digitsCleared once, the idle time after the last digit and not 1 ms before, with the view every flow call is handed; a later full code is handed over whole',
    (count) => {
      const h = clearHarness();
      h.press('481516'.slice(0, count));
      h.scheduler.advanceBy(CODE_IDLE_MS - 1);
      expect(h.steps()).toEqual(['started']);
      h.scheduler.advanceBy(1);
      expect(h.steps()).toEqual(['started', 'digitsCleared']);
      const [atStart, cleared] = h.calls;
      expect(cleared?.view).toBe(atStart?.view);
      expect(cleared?.view).not.toBe(h.session);
      h.scheduler.advanceBy(CODE_IDLE_MS * 6);
      expect(h.clears()).toBe(1);
      // The entry starts again from no digits: the next six digits are the whole code.
      h.press('237419');
      expect(h.collected()).toEqual(['237419']);
      expect(h.steps()).toEqual(['started', 'digitsCleared', 'digitsCollected']);
      expect(flowFailures(h)).toEqual([]);
    },
  );

  it('[F01] the idle time runs from the last digit, and each idle clear reaches the flow once', () => {
    const h = clearHarness();
    h.press('48');
    h.scheduler.advanceBy(CODE_IDLE_MS - 1);
    h.press('1');
    h.scheduler.advanceBy(CODE_IDLE_MS - 1);
    expect(h.clears()).toBe(0);
    h.scheduler.advanceBy(1);
    expect(h.clears()).toBe(1);
    h.press('4815');
    h.scheduler.advanceBy(CODE_IDLE_MS);
    expect(h.clears()).toBe(2);
    expect(h.collected()).toEqual([]);
  });

  it('[F01] digitsCleared is a flow call like the others: one at a time, and the flow can say its prompt again from it; the cleared digits are never handed over', () => {
    const h = clearHarness({
      started: (session) => {
        session.speech.say({ priority: 'answer', render: () => CODE_PROMPT });
        session.input.collect(CODE_ENTRY);
      },
    });
    h.behaviour.digitsCleared = (session) => {
      session.speech.say({ priority: 'answer', render: () => CODE_PROMPT });
    };
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual([CODE_PROMPT]);
    h.press('481');
    h.scheduler.advanceBy(CODE_IDLE_MS);
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual([CODE_PROMPT, CODE_PROMPT]);
    expect(h.maxDepth()).toBe(1);
    expect(h.collected()).toEqual([]);
    expect(flowFailures(h)).toEqual([]);
  });

  it('[F01] no digitsCleared for star, a completed code, hash alone, a quantity entry, a change of mode or a new collection; of all these keys only the hash reaches the flow’s key', () => {
    const h = clearHarness();
    const waitLong = (): void => {
      h.scheduler.advanceBy(CODE_IDLE_MS * 3);
    };
    // Star clears the digits at once; no idle clear follows.
    h.press('48*');
    waitLong();
    // A completed code.
    h.press('481516');
    waitLong();
    // Hash alone adds no digit to a code entry: it goes to the flow's key.
    h.press('#');
    waitLong();
    // A change of mode drops the partial code.
    h.press('48');
    h.session.input.setMode('menu');
    waitLong();
    // A new collection drops it as well.
    h.session.input.collect(CODE_ENTRY);
    h.press('48');
    h.session.input.collect(CODE_ENTRY);
    waitLong();
    // A quantity entry has no idle clear.
    h.session.input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    h.press('12');
    waitLong();
    expect(h.steps()).toEqual(['started', 'digitsCollected', 'key']);
    expect(h.collected()).toEqual(['481516']);
  });

  it('[F01] once the call is over no digitsCleared comes: the idle clear stops with the call', () => {
    const h = clearHarness();
    h.press('481');
    h.session.onClosed('socket');
    expect(h.scheduler.pendingCount()).toBe(0);
    h.scheduler.advanceBy(CODE_IDLE_MS * 3);
    expect(h.steps()).toEqual(['started', 'ended']);
  });

  it('[F01] a clear that waits behind the flow’s own work is not handed over when the call ended meanwhile', () => {
    const h = clearHarness();
    h.press('481');
    h.behaviour.speech = () => {
      // While the flow works on this speech, the idle time runs out, then the call ends.
      h.scheduler.advanceBy(CODE_IDLE_MS);
      h.session.onClosed('socket');
    };
    h.speak('what is the code');
    expect(h.steps()).toEqual(['started', 'speech', 'ended']);
    expect(flowFailures(h)).toEqual([]);
  });

  it('[F01] a flow without digitsCleared is skipped: the entry is still cleared, and nothing is logged as failed', () => {
    const h = clearHarness({ withClears: false });
    h.press('481');
    h.scheduler.advanceBy(CODE_IDLE_MS * 3);
    expect(h.steps()).toEqual(['started']);
    h.press('237419');
    expect(h.collected()).toEqual(['237419']);
    expect(flowFailures(h)).toEqual([]);
  });

  it('[F01] a digitsCleared that throws is logged with fixed words, and the call goes on', () => {
    const h = clearHarness();
    h.behaviour.digitsCleared = () => {
      throw new Error('could not say the prompt again after 481');
    };
    h.press('481');
    h.scheduler.advanceBy(CODE_IDLE_MS);
    expect(flowFailures(h)).toEqual([
      expect.objectContaining({
        event: 'flowFailed',
        flowStep: 'digitsCleared',
        call: 'callhandle',
      }),
    ]);
    expect(h.capture.textWithoutOwnedNumbers()).not.toContain('prompt again');
    h.behaviour.digitsCleared = undefined;
    h.press('237419');
    expect(h.collected()).toEqual(['237419']);
    h.press('48');
    h.scheduler.advanceBy(CODE_IDLE_MS);
    expect(h.clears()).toBe(2);
    expect(flowFailures(h)).toHaveLength(1);
  });
});
