import {
  CallHandleSchema,
  CallSidSchema,
  DraftIdSchema,
  RequestIdSchema,
  type Version,
} from '@hear-my-cart/contracts';
import type { Clock } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, expect } from 'vitest';

import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../src/logging/index.js';
import { yesNo } from '../../../src/voice/dialog/spoken/index.js';
import {
  REPLAY_HOLD_LIMIT_MS,
  createCallSession,
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  createPlaybackTracker,
  createScriptedPlaybackTracker,
  type CallFlow,
  type CallSession,
  type CollectedDigits,
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationRequest,
  type ConsumedKeyResult,
  type EventPlaybackTracker,
  type EventPlaybackTrackerDeps,
  type PendingAnswerResult,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type SessionPrompts,
  type SpeechTurn,
  type UtteranceId,
} from '../../../src/voice/session/index.js';
import { relayMessages } from '../../../src/voice/twilio/messages/index.js';
import type {
  AcceptedCall,
  CallEndSource,
  ConfigMessage,
  DtmfKey,
  OutboundRelayMessage,
  RelayCallMessage,
  RelaySocketPort,
} from '../../../src/voice/twilio/types.js';

/*
 * Shared set-up for the consent-gate specification tests. Every test builds its own session from
 * these helpers; nothing here holds state between tests. The log capture of every harness is
 * searched for a keypad character after each test of every file that imports this module.
 */

/** The log captures of the harnesses built since the last check, oldest first. */
const capturesToCheck: LineCapture[] = [];

/** The log captures the next check will search, oldest first. */
export function capturesAwaitingCheck(): readonly LineCapture[] {
  return [...capturesToCheck];
}

/**
 * Throws when a line of the capture, with only the numeric values of the logger's own top-level
 * fields removed, holds a keypad character: a digit in any script, `*` or `#`. Nothing else is
 * removed from the text first.
 */
export function expectNoKeypadCharacterLogged(log: LineCapture): void {
  const lines = log
    .textWithoutLoggerNumbers()
    .split('\n')
    .filter((line) => KEYPAD_CHARACTER.test(line));
  if (lines.length > 0) {
    throw new Error(`A log line holds a keypad character:\n${lines.join('\n')}`);
  }
}

/**
 * Runs after each test: takes every capture off the list first, then searches each one, so that
 * a failure in one test is not carried into the next.
 */
export function checkHarnessLogs(): void {
  const captures = capturesToCheck.splice(0);
  for (const log of captures) expectNoKeypadCharacterLogged(log);
}

afterEach(() => {
  checkHarnessLogs();
});

/** The clock time at which every test starts. */
export const START_MS = 1_000_000;
/** The guard window after a finished readback. */
export const GUARD_MS = 300;
/** The quiet window after caller speech. */
export const QUIET_MS = 1500;
/**
 * How long after a sign that the caller is speaking (an `interrupt`, a partial prompt, the tracker
 * reporting the readback cut off) an interrupted readback is read again when nothing else follows:
 * the hold limit, or the quiet window when that is longer.
 */
export const HOLD_WAIT_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);
/** How long a caller utterance over a readback lasts, from its `interrupt` to its final prompt. */
export const UTTERANCE_MS = 800;
/** How long a draft lives. */
export const DRAFT_LIFETIME_MS = 45_000;

export const TIMING = { consentGuardMs: GUARD_MS, alertQuietMs: QUIET_MS, coalesceMs: 750 };

/** The lines the session speaks on its own, as this test flow words them. */
export const UNCERTAIN_LINE =
  'Test line: it is not certain the request was heard, nothing was sent.';
export const STOPPED_LINE = 'Test line: the request was interrupted again, nothing was sent.';
export const FEED_LOSS_LINE = 'Test line: the register feed was lost.';
/** The lines for a spoken yes that did not count, one for each kind of question. */
export const NOT_COUNTED_LINES = {
  draft: 'Test line: that answer was not used, so the request was not sent.',
  withdrawal: 'Test line: that answer was not used, so the request was not withdrawn.',
} as const;

/** The same for a yes that may have come too early. */
export const TOO_EARLY_LINES = {
  draft: 'Test line: that answer may have come too early, so the request was not sent.',
  withdrawal: 'Test line: that answer may have come too early, so the request was not withdrawn.',
} as const;

export const PROMPTS: SessionPrompts = {
  consentUncertain: () => UNCERTAIN_LINE,
  readbackStopped: () => STOPPED_LINE,
  feedLoss: () => FEED_LOSS_LINE,
  answerNotCounted: (subject) => NOT_COUNTED_LINES[subject],
  answerTooEarly: (subject) => TOO_EARLY_LINES[subject],
};

/** Distinct readbacks, one per kind of request in these tests. */
export const READBACK_A =
  'Test readback A: change instant coffee from two packets to one. Press 1.';
export const READBACK_B = 'Test readback B: remove the bread. Press 1.';
export const WITHDRAW_OFFER = 'Test offer: withdraw the open request. Press 1.';

/** The version every target starts at in these tests. */
export const TARGET_VERSION: Version = 4;

/** A target the request was built from; tests change `version` to model a register change. */
export interface Target {
  version: Version | null;
}

export function target(version: Version | null = TARGET_VERSION): Target {
  return { version };
}

export interface DraftSpec {
  readonly readback: string;
  readonly draftId?: string;
  readonly target?: Target;
  readonly targetVersion?: Version;
}

/** A draft confirmation request that expires 45 seconds after the clock time it is made at. */
export function draftRequest(clock: Clock, spec: DraftSpec): ConfirmationRequest {
  const current = spec.target ?? target();
  const text = spec.readback;
  return {
    subject: { kind: 'draft', draftId: DraftIdSchema.parse(spec.draftId ?? 'draftA') },
    targetVersion: spec.targetVersion ?? TARGET_VERSION,
    currentTargetVersion: () => current.version,
    readback: () => text,
    expiresAt: clock.now() + DRAFT_LIFETIME_MS,
  };
}

export interface WithdrawalSpec {
  readonly readback: string;
  readonly requestId?: string;
  readonly target?: Target;
  readonly targetVersion?: Version;
}

/** A withdrawal confirmation request that expires 45 seconds after the clock time it is made at. */
export function withdrawalRequest(clock: Clock, spec: WithdrawalSpec): ConfirmationRequest {
  const current = spec.target ?? target();
  const text = spec.readback;
  return {
    subject: {
      kind: 'withdrawal',
      requestId: RequestIdSchema.parse(spec.requestId ?? 'requestA'),
    },
    targetVersion: spec.targetVersion ?? TARGET_VERSION,
    currentTargetVersion: () => current.version,
    readback: () => text,
    expiresAt: clock.now() + DRAFT_LIFETIME_MS,
  };
}

/** A socket port that keeps every message it accepted. It closes only when told to. */
export class RecordingPort implements RelaySocketPort {
  #open = true;
  readonly messages: OutboundRelayMessage[] = [];

  get open(): boolean {
    return this.#open;
  }

  send(message: OutboundRelayMessage): boolean {
    if (!this.#open) return false;
    this.messages.push(message);
    return true;
  }

  close(): void {
    this.#open = false;
  }

  /** The tokens of the text messages accepted from index `from` on. */
  texts(from = 0): string[] {
    return this.messages
      .slice(from)
      .flatMap((message) => (message.type === 'text' ? [message.token] : []));
  }

  /** How many text messages carried exactly `text`. */
  count(text: string): number {
    return this.texts().filter((token) => token === text).length;
  }

  /** The config messages accepted from index `from` on. */
  configs(from = 0): ConfigMessage[] {
    return this.messages
      .slice(from)
      .flatMap((message) => (message.type === 'config' ? [message] : []));
  }
}

export interface Ending {
  readonly confirmation: Confirmation;
  readonly reason: ConfirmationEndReason;
}

/**
 * What a call flow may use of its session: the call session without the members through which the
 * relay delivers messages and starts the call. Declared here so that these tests hold whatever
 * the session names this type.
 */
export type FlowSessionLike = Omit<CallSession, 'onMessage' | 'onClosed' | 'start'>;

type SessionHook = (session: FlowSessionLike) => void;

/** The flow methods, by name. */
export const FLOW_METHODS = [
  'started',
  'key',
  'digitsCollected',
  'speech',
  'consented',
  'confirmationEnded',
  'gateKey',
  'ended',
] as const;
export type FlowMethod = (typeof FLOW_METHODS)[number];

/** What the gate did with a spoken answer, and the confirmation as the flow was given it. */
export interface GateAnswerReport {
  readonly result: PendingAnswerResult;
  readonly pending: Confirmation | null;
}

/** One call of a flow method, with the session object it was handed, kept as it was received. */
export interface Handed {
  readonly method: FlowMethod;
  readonly session: unknown;
}

/**
 * A call flow that records every call it receives, and the session object each call was handed.
 * Tests set the `on…` hooks to act the way a real flow would: open, end or replace a
 * confirmation, or pause.
 */
export class RecordingFlow implements CallFlow {
  readonly prompts: SessionPrompts;
  readonly keys: DtmfKey[] = [];
  readonly speeches: string[] = [];
  /** Every speech turn handed to the flow, in order, kept as a flow keeps one while it works. */
  readonly speechTurns: SpeechTurn[] = [];
  readonly digitEntries: CollectedDigits[] = [];
  readonly consents: Confirmation[] = [];
  readonly endings: Ending[] = [];
  readonly gateKeys: ConsumedKeyResult[] = [];
  /**
   * Every report of a spoken answer, in order. Kept beside `handed` and not in it: a session made
   * without a way to read answers never gives one.
   */
  readonly gateAnswers: GateAnswerReport[] = [];
  readonly callEnds: CallEndSource[] = [];
  /** Every flow call in order, with the session it was handed. */
  readonly handed: Handed[] = [];
  /** The session the most recent flow call was handed, as a flow would keep it. */
  lastSession: FlowSessionLike | null = null;
  startedCount = 0;

  onStarted: SessionHook = () => undefined;
  onKey: (key: DtmfKey, session: FlowSessionLike) => void = () => undefined;
  onSpeech: (text: string, session: FlowSessionLike) => void = () => undefined;
  onConsented: (confirmation: Confirmation, session: FlowSessionLike) => void = () => undefined;
  onGateKey: (
    result: ConsumedKeyResult,
    pending: Confirmation | null,
    session: FlowSessionLike,
  ) => void = () => undefined;

  constructor(prompts: SessionPrompts = PROMPTS) {
    this.prompts = prompts;
  }

  #record(method: FlowMethod, session: FlowSessionLike): void {
    this.handed.push({ method, session });
    this.lastSession = session;
  }

  started(session: FlowSessionLike): void {
    this.#record('started', session);
    this.startedCount += 1;
    this.onStarted(session);
  }

  key(key: DtmfKey, session: FlowSessionLike): void {
    this.#record('key', session);
    this.keys.push(key);
    this.onKey(key, session);
  }

  digitsCollected(entry: CollectedDigits, session: FlowSessionLike): void {
    this.#record('digitsCollected', session);
    this.digitEntries.push(entry);
  }

  speech(turn: SpeechTurn, session: FlowSessionLike): void {
    this.#record('speech', session);
    this.speeches.push(turn.text);
    this.speechTurns.push(turn);
    this.onSpeech(turn.text, session);
  }

  consented(confirmation: Confirmation, session: FlowSessionLike): void {
    this.#record('consented', session);
    this.consents.push(confirmation);
    this.onConsented(confirmation, session);
  }

  confirmationEnded(
    confirmation: Confirmation,
    reason: ConfirmationEndReason,
    session: FlowSessionLike,
  ): void {
    this.#record('confirmationEnded', session);
    this.endings.push({ confirmation, reason });
  }

  gateKey(result: ConsumedKeyResult, pending: Confirmation | null, session: FlowSessionLike): void {
    this.#record('gateKey', session);
    this.gateKeys.push(result);
    this.onGateKey(result, pending, session);
  }

  gateAnswer(result: PendingAnswerResult, pending: Confirmation | null): void {
    this.gateAnswers.push({ result, pending });
  }

  ended(source: CallEndSource, session: FlowSessionLike): void {
    this.#record('ended', session);
    this.callEnds.push(source);
  }

  /** The reasons of every ending so far, in order. */
  reasons(): ConfirmationEndReason[] {
    return this.endings.map((ending) => ending.reason);
  }
}

export interface Harness<Tracker extends PlaybackTracker> {
  readonly scheduler: FakeScheduler;
  readonly port: RecordingPort;
  readonly tracker: Tracker;
  readonly flow: RecordingFlow;
  readonly session: CallSession;
  readonly call: AcceptedCall;
  readonly log: LineCapture;
}

function build<Tracker extends PlaybackTracker>(tracker: Tracker): Harness<Tracker> {
  return buildWith(() => tracker);
}

export interface BuildOptions {
  /**
   * True when the session reads a final transcript as a yes or a no, with the list the server uses.
   * Default: false, and then speech is never an answer.
   */
  readonly readsAnswers?: boolean;
  /** The lines that the session speaks on its own. Default: `PROMPTS`. */
  readonly prompts?: SessionPrompts;
}

/** A session with a tracker that is made from the clock and the logger of the call. */
export function buildWith<Tracker extends PlaybackTracker>(
  makeTracker: (deps: EventPlaybackTrackerDeps) => Tracker,
  { readsAnswers = false, prompts }: BuildOptions = {},
): Harness<Tracker> {
  const scheduler = createFakeScheduler(START_MS);
  const port = new RecordingPort();
  const flow = new RecordingFlow(prompts);
  const log = createLineCapture();
  capturesToCheck.push(log);
  const logger = createLogger({ level: 'debug', destination: log.destination });
  const tracker = makeTracker({ clock: scheduler, logger });
  const call: AcceptedCall = {
    handle: CallHandleSchema.parse('specCallOne'),
    callSid: CallSidSchema.parse('CA' + '0'.repeat(31) + '1'),
  };
  const session = createCallSession({
    call,
    port,
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: TIMING,
    tracker,
    flow,
    ...(readsAnswers ? { readAnswer: yesNo } : {}),
  });
  return { scheduler, port, tracker, flow, session, call, log };
}

/** A session with the scripted tracker: the test says when an utterance finished playing. */
export function scriptedHarness(): Harness<ScriptedPlaybackTracker> {
  return build(createScriptedPlaybackTracker());
}

/** A session with the fail-closed tracker: no utterance is ever known to have finished. */
export function failClosedHarness(): Harness<PlaybackTracker> {
  return build(createFailClosedPlaybackTracker());
}

/** A session with the event tracker: what has finished playing is judged from the platform's events. */
export function eventHarness(): Harness<EventPlaybackTracker> {
  return buildWith((deps) => createEventPlaybackTracker(deps));
}

/** The playback trackers a phone call can have. */
export const PHONE_TRACKERS = ['fail-closed', 'event'] as const;
export type PhoneTracker = (typeof PHONE_TRACKERS)[number];

/** A session with the tracker the setting names, made the way a phone call gets it. */
export function phoneHarness(variant: PhoneTracker): Harness<PlaybackTracker> {
  const h = buildWith((deps) => createPlaybackTracker(variant, deps));
  expect(h.tracker.variant).toBe(variant);
  return h;
}

/* The platform's messages about speech, as they come over the relay socket. */

/** One message of the relay socket, before it is read. */
export type WireFrame = Readonly<Record<string, unknown>>;

/** The call begins (`on`) or stops (`off`) to speak. */
export const callSpeaks = (value: unknown): WireFrame => ({
  type: 'info',
  name: 'agentSpeaking',
  value,
});
/** The caller begins (`on`) or stops (`off`) to speak. */
export const callerSpeaks = (value: unknown): WireFrame => ({
  type: 'info',
  name: 'clientSpeaking',
  value,
});
/** A piece of what the call says has been played. */
export const piecePlayed = (value: unknown): WireFrame => ({
  type: 'info',
  name: 'tokensPlayed',
  value,
});
/** The caller cut off what the call was saying. */
export const cutOff = (spokenSoFar = ''): WireFrame => ({
  type: 'interrupt',
  utteranceUntilInterrupt: spokenSoFar,
  durationUntilInterruptMs: 500,
});
export const keyFrame = (digit: DtmfKey): WireFrame => ({ type: 'dtmf', digit });
/** The caller's words, complete unless `last` is false. */
export const wordsFrame = (voicePrompt: string, last = true): WireFrame => ({
  type: 'prompt',
  voicePrompt,
  lang: 'en-US',
  last,
});

/**
 * Hands one frame to the session as the socket does, read by the server's own message schemas. The
 * timers do not run: what the call says to it has not been sent yet.
 */
export function arrive(h: Harness<PlaybackTracker>, frame: WireFrame): void {
  const message = relayMessages.parseInbound(JSON.stringify(frame));
  if (message.type === 'setup') throw new Error('A set-up message never reaches a session.');
  h.session.onMessage(message);
}

/** Hands frames to the session one by one, and lets the timers due at that instant run after each. */
export function receive(h: Harness<PlaybackTracker>, ...frames: readonly WireFrame[]): void {
  for (const frame of frames) {
    arrive(h, frame);
    settle(h);
  }
}

/** The sentences of a line: the platform reports each as played when it ends. */
export function sentencesOf(line: string): string[] {
  return line.split(/(?<=[.?!])\s+/u);
}

/** From the sending of a line in silence to its first audio, in milliseconds. */
export const OPENING_MS = 270;
/** How long one sentence plays, in milliseconds. */
export const SENTENCE_MS = 1400;

/** The platform begins to play these lines and reports so many of their sentences as played. */
export function startPlaying(
  h: Harness<PlaybackTracker>,
  sentences: number,
  ...lines: readonly string[]
): void {
  h.scheduler.advanceBy(OPENING_MS);
  receive(h, callSpeaks('on'));
  for (const sentence of lines.flatMap(sentencesOf).slice(0, sentences)) {
    h.scheduler.advanceBy(SENTENCE_MS);
    receive(h, piecePlayed(sentence));
  }
}

/** The platform plays these lines to their end in one go. The last event comes at this instant. */
export function playOut(h: Harness<PlaybackTracker>, ...lines: readonly string[]): void {
  startPlaying(h, lines.flatMap(sentencesOf).length, ...lines);
  receive(h, callSpeaks('off'));
}

/** Runs the timers due at the current instant: speech queued now has been sent afterwards. */
export function settle(h: Harness<PlaybackTracker>): void {
  h.scheduler.advanceBy(0);
}

/**
 * Starts the session with a flow that opens one confirmation from `started`, as a real flow does
 * after a request has been drafted, and lets the readback go out. Returns the snapshot `begin`
 * returned.
 */
export function openConfirmation<Tracker extends PlaybackTracker>(
  h: Harness<Tracker>,
  make: (clock: Clock) => ConfirmationRequest,
): Confirmation {
  const opened: Confirmation[] = [];
  h.flow.onStarted = (session) => {
    opened.push(session.gate.begin(make(h.scheduler)));
  };
  h.session.start();
  settle(h);
  const first = opened[0];
  if (first === undefined) throw new Error('The flow did not open a confirmation.');
  return first;
}

/** Opens a confirmation for draft A with readback A and the given target. */
export function openDraftA<Tracker extends PlaybackTracker>(
  h: Harness<Tracker>,
  current: Target = target(),
): Confirmation {
  return openConfirmation(h, (clock) =>
    draftRequest(clock, { readback: READBACK_A, target: current }),
  );
}

/** The pending confirmation; fails the test when there is none. */
export function pendingOf(h: Harness<PlaybackTracker>): Confirmation {
  const pending = h.session.gate.pending();
  expect(pending, 'a confirmation should be pending').not.toBeNull();
  if (pending === null) throw new Error('No confirmation is pending.');
  return pending;
}

/** The readback in flight of the pending confirmation; fails the test when there is none. */
export function readbackInFlight(h: Harness<PlaybackTracker>): UtteranceId {
  const id = pendingOf(h).utteranceId;
  expect(id, 'a readback should be in flight').not.toBeNull();
  if (id === null) throw new Error('No readback is in flight.');
  return id;
}

/** Delivers keys one by one, letting the timers due at each instant run after each. */
export function press(h: Harness<PlaybackTracker>, ...keys: DtmfKey[]): void {
  for (const digit of keys) {
    h.session.onMessage({ type: 'dtmf', digit });
    settle(h);
  }
}

export function promptMessage(text: string, final: boolean): RelayCallMessage {
  return { type: 'prompt', text, final, language: null };
}

export const INTERRUPT_MESSAGE: RelayCallMessage = {
  type: 'interrupt',
  utteranceUntilInterrupt: null,
  durationUntilInterruptMs: null,
};

/** Delivers caller speech, then lets the timers due at that instant run. */
export function speak(h: Harness<PlaybackTracker>, text: string, final: boolean): void {
  h.session.onMessage(promptMessage(text, final));
  settle(h);
}

/** Delivers an `interrupt` message, then lets the timers due at that instant run. */
export function interruptCall(h: Harness<PlaybackTracker>): void {
  h.session.onMessage(INTERRUPT_MESSAGE);
  settle(h);
}

/** Declares the readback in flight finished. Returns its id. */
export function finishReadback(h: Harness<ScriptedPlaybackTracker>): UtteranceId {
  settle(h);
  const id = readbackInFlight(h);
  h.tracker.finish(id);
  return id;
}

/** Finishes the readback in flight and waits out the guard window: the gate is armed after. */
export function arm(h: Harness<ScriptedPlaybackTracker>): void {
  finishReadback(h);
  h.scheduler.advanceBy(GUARD_MS);
  expect(pendingOf(h).state).toBe('armed');
}

/** A transcript that is a question, not a new request. */
export const QUESTION = 'what is the total';

/**
 * One caller utterance over a readback, as the platform reports it: an `interrupt` when the caller
 * starts to speak and, `UTTERANCE_MS` later, the final prompt when the utterance is complete. The
 * wait for the replay ends `QUIET_MS` after the final prompt.
 */
export function utteranceOver(h: Harness<PlaybackTracker>, text = QUESTION): void {
  interruptCall(h);
  h.scheduler.advanceBy(UTTERANCE_MS);
  speak(h, text, true);
}

/**
 * Talks over the readback in flight with one caller utterance (see `utteranceOver`) and waits out
 * the quiet window after it, as many times as given. Each round is one interrupted readback; the
 * readback is read again, or the stopped line said, at the end of each round.
 */
export function speakOverReadbacks(h: Harness<PlaybackTracker>, times: number): void {
  for (let round = 0; round < times; round += 1) {
    settle(h);
    readbackInFlight(h);
    h.scheduler.advanceBy(100);
    utteranceOver(h);
    h.scheduler.advanceBy(QUIET_MS);
  }
}

/**
 * Interrupts the readback in flight with an `interrupt` message that no final prompt follows, and
 * waits out the hold wait, as many times as given. Each round is one interrupted readback; the
 * readback is read again, or the stopped line said, at the end of each round.
 */
export function interruptReadbacksAlone(h: Harness<PlaybackTracker>, times: number): void {
  for (let round = 0; round < times; round += 1) {
    settle(h);
    readbackInFlight(h);
    h.scheduler.advanceBy(100);
    interruptCall(h);
    h.scheduler.advanceBy(HOLD_WAIT_MS);
  }
}

/**
 * Starts a session whose flow pauses on `*` and opens a confirmation for readback A from `#`, as
 * the guided keypad request does, pauses, and lets the readback go out.
 */
export function openPausedKeypadRequest(): Harness<ScriptedPlaybackTracker> {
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

/** A flow hook that pauses or resumes on `*`, as the normal call does. */
export function pauseOnStar(key: DtmfKey, session: FlowSessionLike): void {
  if (key === '*') session.setPaused(!session.paused());
}
