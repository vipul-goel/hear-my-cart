import { CallHandleSchema, CallSidSchema, type InputMode, type Sku } from '@hear-my-cart/contracts';
import type { Catalog } from '@hear-my-cart/domain/catalog';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, expect } from 'vitest';

import {
  SAMPLE_LINES,
  createFakeFacades,
  type FakeFacades,
  type FakeLineSeed,
} from '../../../../../../tests/support/fake-facade/index.js';
import { createFakeIntentProvider, type FakeIntentProvider } from '../../../ai/index.js';
import { loadConfig, type AppConfig } from '../../../config/index.js';
import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../logging/index.js';
import type {
  BasketNotice,
  CallMessage,
  QueryFacade,
  RequestFacade,
  SessionFacade,
  VoiceFacades,
} from '../../../services/facade.js';
import {
  createCallSession,
  createScriptedPlaybackTracker,
  type CallFlow,
  type CallSession,
  type FlowConsentGate,
  type FlowSayOptions,
  type FlowSession,
  type FlowSpeechQueue,
  type PlaybackTracker,
  type ReadAgainReason,
  type ScriptedPlaybackTracker,
  type SpeechTurn,
  type Turn,
  type Utterance,
  type UtteranceId,
} from '../../session/index.js';
import { countSpokenWords } from '../../session/call/certainly-after.js';
import {
  CALLER_OFF,
  CALLER_ON,
  playedOut,
  type Wire,
} from '../../session/playback/test-support.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage, RelaySocketPort } from '../../twilio/types.js';
import { createAlertsDialog } from '../alerts/index.js';
import { yesNo } from '../spoken/index.js';
import type { DialogDeps, Resolution, Resolver } from '../types.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import { conversationParts, createConversationFlow, type ConversationParts } from './index.js';

/*
 * One call for the tests of the conversation: the fake facades of the call over its in-memory
 * basket, and a real call session (speech queue, consent gate, turns, input modes) over a fake relay
 * socket, with the scripted playback tracker and the scriptable fake intent provider. Time moves
 * only on the fake scheduler. Every text sent to the caller is kept, and so is every utterance the
 * flow queued and every turn it said it had worked out.
 *
 * The conversation is built from its real dialog modules, each wrapped so that every call into it is
 * written to the call's trace: `part.method` when it starts and `/part.method` when it returns. The
 * request and session facades write their sending, withdrawing and solo calls to the same trace, so
 * a test can see which module took a turn, and that a request was sent only from inside the draft
 * dialog's `consented`.
 *
 * After each test, every call it built is checked: no log line holds a keypad character (the strict
 * keypad check) or an item's name or unit. Nothing here is used by production code.
 */

/** Words of the demo catalog that must never appear in a log line. */
const ITEM_WORDS =
  /\b(?:coffee|instant|filter|bread|rice|tea|packets?|loaf|loaves|bags?|box(?:es)?)\b/i;

/** The line that stops the replays after three interrupted readings, word for word. */
export { STOPPED_OFFER, STOPPED_REQUEST, STOPPED_REQUEST_UNCHECKED } from './key-lines-support.js';

/** The guard window after a readback, as the default configuration gives it. */
export const GUARD_MS = 300;
/** The quiet window after caller speech, as the default configuration gives it. */
export const QUIET_MS = 1_500;
/** How long before the words the platform reports that the caller began: the shortest on a live call. */
const SPEECH_MS = 500;
/** How long a caller thinks before speaking, when nothing depends on it. */
const BEFORE_ANSWER_MS = 1_000;

/**
 * How long after a moment these words come at the earliest, when the call must take them as begun
 * after it: a yes, and the first words on a basket (session/call/certainly-after.ts).
 */
const inGoodTimeMs = (text: string): number => 2_520 + 600 * countSpokenWords(text);
/** The silence before the welcome choices are said again, as the default configuration gives it. */
export const WELCOME_SILENCE_MS = 8_000;

/**
 * From the welcome being queued to the goodbye, with no input at all: the welcome's estimated
 * speaking time and the silence, then, for each of the two unanswered repeats, the choices'
 * estimated speaking time and the silence. The second repeat also names 1 and 2.
 */
export const WELCOME_TO_GOODBYE_MS =
  estimatedSpeakingMs(welcome()) +
  WELCOME_SILENCE_MS +
  estimatedSpeakingMs(welcomeChoices()) +
  WELCOME_SILENCE_MS +
  estimatedSpeakingMs(welcomeChoices(true)) +
  WELCOME_SILENCE_MS;

export interface ConversationHarnessOptions {
  /** How the call's facades start: with no basket (the default), linked to a lane, or solo. */
  readonly start?: 'unpaired' | 'linked' | 'solo';
  /** The basket's lines once the call has one. Default: the sample basket. */
  readonly lines?: readonly FakeLineSeed[];
  /**
   * What the simulated cashier of a solo demo still scans onto those lines, one item each time the
   * solo dialog asks. Default: nothing, so that the demo has its whole bill from the start.
   */
  readonly toScan?: readonly Sku[];
  /** The catalog of the store. Default: the bundled demo catalog. */
  readonly catalog?: Catalog;
  /** The code the facades accept and the lane it reserves. Default: no code is accepted. */
  readonly pairing?: { readonly code: string; readonly lane: string };
  /** The configuration's environment. Default: none, so every value is its default. */
  readonly env?: Record<string, string>;
  /**
   * True for a call that reads the bill by itself, as every real call does. Default: false, so that a
   * test of anything else hears no line of it (`withoutReading`).
   */
  readonly reads?: boolean;
  /** Builds the dialog modules from the real ones. Default: the real ones as they are. */
  readonly parts?: (real: ConversationParts, deps: DialogDeps) => ConversationParts;
  /** Builds the whole call flow instead. Default: the conversation over the traced modules. */
  readonly flow?: (deps: DialogDeps) => CallFlow;
  /**
   * The tracker the call session is given, built over the scripted one, for example so that its
   * answers are `unknown` as on a live call. The harness still finishes and interrupts readbacks
   * through the scripted one. Default: the scripted one as it is.
   */
  readonly track?: (scripted: ScriptedPlaybackTracker) => PlaybackTracker;
  /**
   * Asked each time the flow asks its view of the session to end the call: true makes that call
   * throw, and the session is not asked. Default: every call reaches the session.
   */
  readonly endThrows?: () => boolean;
  /**
   * Asked each time a line goes to the socket: true makes the send throw, and the line is lost.
   * Default: every line is sent.
   */
  readonly sendThrows?: () => boolean;
  /**
   * Asked each time the flow tells its view of the session that speech starts afresh: true makes
   * that call throw, and the session is not told. Default: every call reaches the session.
   */
  readonly afreshThrows?: () => boolean;
  /**
   * True for a call whose caller has long since spoken on its basket. The session is then not told
   * that speech starts afresh, so the first words of the test are used even when no time has passed
   * and no start of speech was reported, as in a test whose words come before the first line of the
   * basket is sent. No phone call is like that: what a call does with the first words on a basket is
   * in words-soon-after-link.test.ts and words-begun-before.test.ts. Default: false.
   */
  readonly spokenOnBasket?: boolean;
  /**
   * How the register takes a withdrawal: it is carried out when `now` is called, and the call has its
   * answer when the promise settles. Default: at once.
   */
  readonly withdraws?: (now: () => Withdrawn) => Withdrawn;
}

type Withdrawn = ReturnType<RequestFacade['withdraw']>;

interface FakePort extends RelaySocketPort {
  readonly sent: OutboundRelayMessage[];
}

export interface ConversationHarness {
  readonly scheduler: FakeScheduler;
  readonly config: AppConfig;
  readonly fakes: FakeFacades;
  /** What the flow is built with. */
  readonly deps: DialogDeps;
  readonly flow: CallFlow;
  readonly callSession: CallSession;
  readonly tracker: ScriptedPlaybackTracker;
  readonly intents: FakeIntentProvider;
  readonly capture: LineCapture;
  /**
   * Every call into a dialog module (`part.method`, then `/part.method` when it returns) and every
   * send, withdrawal and solo step through the facades (`facade request.submit`), in order.
   */
  readonly trace: string[];
  /** The flow's view of the session, recording what the flow queues and works out. */
  view(): FlowSession;
  /** Every utterance the flow queued through the session, oldest first. */
  readonly queued: readonly Utterance[];
  /** Every turn the flow told the gate it had worked out, in order. */
  readonly understood: readonly Turn[];
  /**
   * For each of those turns, in the same order, why the question that waits is to be read again
   * after it; null when the flow gave no reason.
   */
  readonly reasons: readonly (ReadAgainReason | null)[];
  /** Every final caller utterance the session handed to the flow, oldest first. */
  readonly turns: readonly SpeechTurn[];
  /** Every text sent to the caller, oldest first. */
  said(): string[];
  /** The texts sent since the previous call of `fresh` (or since the start). */
  fresh(): string[];
  /** The type of every message sent, oldest first. */
  types(): string[];
  /** The calls into dialog modules since the previous call of `freshCalls`, outermost only. */
  freshCalls(): string[];
  press(keys: string): void;
  /**
   * Caller speech: a final prompt, or a partial one. The first words after the call reached its
   * basket come so long after it that the call uses them, and half a second before them the platform
   * reports that the caller began to speak. All others come at once, with no time passing.
   */
  speak(text: string, final?: boolean): void;
  /**
   * The caller says this as on a phone, beginning so long from now. Unless the test says how long, it
   * is a second, or longer for a clear yes to a question that waits and for the first words on a
   * basket, so that the call can tell that they began in time. The platform reports that the caller
   * began to speak and, half a second or `forMs` later, that the caller stopped, and hands over the
   * words.
   * Whatever is due meanwhile happens, and what is said for the words at once is sent. This is how a
   * yes to a question is said: with `speak` the words come at once, mostly too soon for a yes to count.
   */
  utter(text: string, afterMs?: number, forMs?: number): Promise<void>;
  /** The platform reports that the caller cut into the speech. */
  interrupt(): void;
  /** Lets due timers and pending model answers run, then moves time on by `ms`. */
  settle(ms?: number): Promise<void>;
  /** The call's input mode now. */
  inputMode(): InputMode;
  /** The socket closed: the call is over. */
  hangUp(): void;
  /** Lets the pending readback be sent, declares it finished and waits out the guard window. */
  armReadback(): Promise<void>;
  /** How many listeners are subscribed to the query facade's notices now. */
  noticeListeners(): number;
  /** How many listeners are subscribed to the call's messages now. */
  messageListeners(): number;
}

const capturesOfThisTest: LineCapture[] = [];

afterEach(() => {
  for (const capture of capturesOfThisTest.splice(0)) {
    const logged = capture.textWithoutLoggerNumbers();
    expect(logged, 'a log line holds a keypad character').not.toMatch(KEYPAD_CHARACTER);
    expect(logged, 'a log line holds an item word').not.toMatch(ITEM_WORDS);
  }
});

export function configFor(env: Record<string, string> = {}): AppConfig {
  // Built at run time: a well-formed session secret, never a real one.
  const loaded = loadConfig(env, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('The configuration was refused.');
  return loaded.config;
}

function fakePort(sendThrows: () => boolean): FakePort {
  const sent: OutboundRelayMessage[] = [];
  let open = true;
  return {
    sent,
    get open(): boolean {
      return open;
    },
    send(message: OutboundRelayMessage): boolean {
      if (!open) return false;
      if (message.type === 'text' && sendThrows()) throw new Error('The socket failed.');
      sent.push(message);
      return true;
    },
    close(): void {
      open = false;
    },
  };
}

/**
 * The same object with every method written to the trace as it starts and as it returns. A copy,
 * since the modules are frozen: their methods cannot be swapped in place.
 */
export function traced<T extends object>(name: string, target: T, trace: string[]): T {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(target)) {
    const value: unknown = Reflect.get(target, key);
    copy[key] =
      typeof value === 'function'
        ? (...args: unknown[]): unknown => {
            trace.push(`${name}.${key}`);
            try {
              return Reflect.apply(value, target, args) as unknown;
            } finally {
              trace.push(`/${name}.${key}`);
            }
          }
        : value;
  }
  return copy as T;
}

/**
 * The parts of a call that reads nothing of the bill by itself, as a conversation without that part
 * is: its first line says what to ask, and the alerts work.
 */
export function withoutReading(parts: ConversationParts, deps: DialogDeps): ConversationParts {
  const { reading, ...others } = parts;
  return reading === undefined ? parts : { ...others, alerts: createAlertsDialog(deps) };
}

/** The same, of the parts that every call is built with: for a test of something else. */
export const partsWithoutReading = (deps: DialogDeps): ConversationParts =>
  withoutReading(conversationParts(deps), deps);

/**
 * The seven dialog modules of a conversation, traced. The key places, shared with the pause dialog,
 * the pairing, outcomes and solo dialogs with what is known of the scans, the reading of the bill and
 * the notice listeners are passed on as they are, untraced: a trace lists the calls into the seven
 * modules only, and the others are followed by what the call says. So is what the alerts dialog is
 * told of each line, which is no step that a turn is routed to.
 */
export function tracedParts(parts: ConversationParts, trace: string[]): ConversationParts {
  const { said } = parts.alerts;
  return {
    ...(parts.reading === undefined ? {} : { reading: parts.reading }),
    welcome: traced('welcome', parts.welcome, trace),
    resolver: traced('resolver', parts.resolver, trace),
    draft: traced('draft', parts.draft, trace),
    guided: traced('guided', parts.guided, trace),
    alerts: { ...traced('alerts', parts.alerts, trace), ...(said === undefined ? {} : { said }) },
    help: traced('help', parts.help, trace),
    pause: traced('pause', parts.pause, trace),
    keyPlaces: parts.keyPlaces,
    pairing: parts.pairing,
    outcomes: parts.outcomes,
    solo: parts.solo,
    soloScans: parts.soloScans,
    noticeListeners: parts.noticeListeners,
  };
}

/** The outermost module calls of a stretch of the trace: the dialogs a turn was routed to. */
export function outermost(trace: readonly string[]): string[] {
  const calls: string[] = [];
  let depth = 0;
  for (const entry of trace) {
    if (entry.startsWith('facade ')) continue;
    if (entry.startsWith('/')) {
      depth -= 1;
      continue;
    }
    if (depth === 0) calls.push(entry);
    depth += 1;
  }
  return calls;
}

/**
 * The flow's view of the session, recording every utterance queued and every turn worked out. Its
 * `end` throws, without asking the session, whenever `endThrows` says so, and so does its
 * `input.speechStartsAfresh` whenever `afreshThrows` says so. Otherwise `startsAfresh` is handed
 * what tells the session, and calls it if the session is to be told (`spokenOnBasket`).
 */
function recordingView(
  inner: FlowSession,
  queued: Utterance[],
  understood: Turn[],
  reasons: (ReadAgainReason | null)[],
  endThrows: () => boolean,
  afreshThrows: () => boolean,
  startsAfresh: (tellSession: () => void) => void,
): FlowSession {
  const { sayAside, aheadOfReading } = inner.speech;
  const input: FlowSession['input'] = Object.freeze({
    ...inner.input,
    speechStartsAfresh: () => {
      if (afreshThrows()) throw new Error('The session could not be told.');
      startsAfresh(() => inner.input.speechStartsAfresh?.());
    },
  });
  const speech: FlowSpeechQueue = Object.freeze({
    say(utterance: Utterance, options?: FlowSayOptions): UtteranceId {
      queued.push(utterance);
      return options === undefined
        ? inner.speech.say(utterance)
        : inner.speech.say(utterance, options);
    },
    repeat: (): UtteranceId | null => inner.speech.repeat(),
    cancel: (id: UtteranceId): boolean => inner.speech.cancel(id),
    waiting: (): number => inner.speech.waiting(),
    // An aside is no utterance of the conversation, so it is not among those recorded.
    ...(sayAside === undefined ? {} : { sayAside }),
    ...(aheadOfReading === undefined ? {} : { aheadOfReading }),
    cutUnheard: (id: UtteranceId): boolean => inner.speech.cutUnheard?.(id) === true,
    askedBackLast: (): boolean => inner.speech.askedBackLast?.() === true,
  });
  const gate: FlowConsentGate = Object.freeze({
    begin: (request) => inner.gate.begin(request),
    pending: () => inner.gate.pending(),
    interrupted: (signal) => {
      inner.gate.interrupted(signal);
    },
    end: (reason) => {
      inner.gate.end(reason);
    },
    understood: (turn, then) => {
      understood.push(turn);
      reasons.push(then ?? null);
      if (then === undefined) inner.gate.understood(turn);
      else inner.gate.understood(turn, then);
    },
  });
  return Object.freeze({
    handle: inner.handle,
    turns: inner.turns,
    input,
    speech,
    playback: inner.playback,
    gate,
    get ended(): boolean {
      return inner.ended;
    },
    paused: () => inner.paused(),
    setPaused: (next: boolean) => {
      inner.setPaused(next);
    },
    end: () => {
      if (endThrows()) throw new Error('The session could not end the call.');
      inner.end();
    },
  });
}

export function conversationHarness(options: ConversationHarnessOptions = {}): ConversationHarness {
  const scheduler = createFakeScheduler(1_000_000);
  const config = configFor(options.env);
  const capture = createLineCapture();
  capturesOfThisTest.push(capture);
  const handle = CallHandleSchema.parse('conversationcall');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const fakes = createFakeFacades({
    clock: scheduler,
    call: handle,
    lines: options.lines ?? SAMPLE_LINES,
    start: options.start ?? 'unpaired',
    ...(options.toScan === undefined ? {} : { toScan: options.toScan }),
    ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
    ...(options.pairing === undefined ? {} : { pairing: options.pairing }),
  });
  const trace: string[] = [];

  // The facades as the flow sees them: the fakes', with their listeners counted and every send,
  // withdrawal and solo step written to the trace.
  const notices = new Set<(notice: BasketNotice) => void>();
  const messages = new Set<(message: CallMessage) => void>();
  const query: QueryFacade = {
    view: () => fakes.query.view(),
    onNotice(listener) {
      const off = fakes.query.onNotice(listener);
      notices.add(listener);
      return () => {
        off();
        notices.delete(listener);
      };
    },
    close() {
      fakes.query.close();
      notices.clear();
    },
  };
  const request: RequestFacade = {
    open: () => fakes.request.open(),
    latest: () => fakes.request.latest(),
    submit(consent) {
      trace.push('facade request.submit');
      return fakes.request.submit(consent);
    },
    withdraw(consent) {
      trace.push('facade request.withdraw');
      const now = (): Withdrawn => fakes.request.withdraw(consent);
      return options.withdraws === undefined ? now() : options.withdraws(now);
    },
  };
  const session: SessionFacade = {
    standing: () => fakes.session.standing(),
    enterCode(code) {
      trace.push('facade session.enterCode');
      return fakes.session.enterCode(code);
    },
    confirmLane() {
      trace.push('facade session.confirmLane');
      return fakes.session.confirmLane();
    },
    rejectLane() {
      trace.push('facade session.rejectLane');
      return fakes.session.rejectLane();
    },
    startSolo() {
      trace.push('facade session.startSolo');
      return fakes.session.startSolo();
    },
    soloSignal(signal) {
      trace.push('facade session.soloSignal');
      return fakes.session.soloSignal(signal);
    },
    onMessage(listener) {
      const off = fakes.session.onMessage(listener);
      messages.add(listener);
      return () => {
        off();
        messages.delete(listener);
      };
    },
  };
  const facades: VoiceFacades = { query, draft: fakes.draft, request, session };

  const intents = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger,
    timeoutMs: config.timing.modelTimeoutMs,
  });
  const deps: DialogDeps = {
    call: handle,
    config,
    logger,
    clock: scheduler,
    scheduler,
    intents,
    facades,
  };

  const queued: Utterance[] = [];
  const understood: Turn[] = [];
  const reasons: (ReadAgainReason | null)[] = [];
  const turns: SpeechTurn[] = [];
  /** When the session was told that speech starts afresh; null once the caller has spoken since. */
  let freshSince: number | null = null;
  /** How long from now these words come at the earliest if they are the first on the basket; else 0. */
  const firstWordsInMs = (text: string): number =>
    freshSince === null ? 0 : freshSince + inGoodTimeMs(text) - scheduler.now();
  let recorded: FlowSession | null = null;
  const viewOf = (inner: FlowSession): FlowSession => {
    recorded ??= recordingView(
      inner,
      queued,
      understood,
      reasons,
      options.endThrows ?? (() => false),
      options.afreshThrows ?? (() => false),
      (tellSession) => {
        if (options.spokenOnBasket === true) return;
        freshSince = scheduler.now();
        tellSession();
      },
    );
    return recorded;
  };

  const build =
    options.flow ??
    ((built: DialogDeps): CallFlow => {
      const whole = conversationParts(built);
      const real = options.reads === true ? whole : withoutReading(whole, built);
      const parts = options.parts === undefined ? real : options.parts(real, built);
      return createConversationFlow(built, tracedParts(parts, trace));
    });
  const inner = build(deps);
  const flow: CallFlow = {
    prompts: inner.prompts,
    started(target) {
      inner.started(viewOf(target));
    },
    key(key, target) {
      inner.key(key, viewOf(target));
    },
    digitsCollected(entry, target) {
      inner.digitsCollected(entry, viewOf(target));
    },
    digitsCleared(target) {
      inner.digitsCleared?.(viewOf(target));
    },
    digitsRestarted(target) {
      inner.digitsRestarted?.(viewOf(target));
    },
    speech(turn, target) {
      turns.push(turn);
      inner.speech(turn, viewOf(target));
    },
    consented(confirmation, target, answerToCome) {
      inner.consented(confirmation, viewOf(target), answerToCome);
    },
    confirmationEnded(confirmation, reason, target) {
      inner.confirmationEnded(confirmation, reason, viewOf(target));
    },
    gateKey(result, pending, target) {
      inner.gateKey?.(result, pending, viewOf(target));
    },
    gateAnswer(result, pending, target) {
      inner.gateAnswer?.(result, pending, viewOf(target));
    },
    callerActive(target) {
      inner.callerActive?.(viewOf(target));
    },
    lineSent: (words) => inner.lineSent?.(words) ?? (() => undefined),
    linesCut(cut, target) {
      inner.linesCut?.(cut, viewOf(target));
    },
    ended(source, target) {
      inner.ended(source, viewOf(target));
    },
  };

  const port = fakePort(options.sendThrows ?? (() => false));
  const tracker = createScriptedPlaybackTracker();
  const callSession = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'e'.repeat(32)) },
    port,
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: config.timing,
    tracker: options.track === undefined ? tracker : options.track(tracker),
    flow,
    readAnswer: yesNo,
  });

  const deliver = (wire: Record<string, unknown>): void => {
    const message = relayMessages.parseInbound(JSON.stringify(wire));
    if (message.type === 'setup') throw new Error('not a call message');
    callSession.onMessage(message);
  };
  const texts = (): string[] =>
    port.sent.flatMap((message) => (message.type === 'text' ? [message.token] : []));
  let seenTexts = 0;
  let seenTrace = 0;

  const harness: ConversationHarness = {
    scheduler,
    config,
    fakes,
    deps,
    flow: inner,
    callSession,
    tracker,
    intents,
    capture,
    trace,
    view() {
      if (recorded === null) throw new Error('The call has not started.');
      return recorded;
    },
    queued,
    understood,
    reasons,
    turns,
    said: texts,
    fresh() {
      const all = texts();
      const recent = all.slice(seenTexts);
      seenTexts = all.length;
      return recent;
    },
    types: () => port.sent.map((message) => message.type),
    freshCalls() {
      const recent = trace.slice(seenTrace);
      seenTrace = trace.length;
      return outermost(recent);
    },
    press(keys) {
      for (const key of keys) deliver({ type: 'dtmf', digit: key });
    },
    speak(text, final = true) {
      if (final && freshSince !== null && !callSession.paused()) {
        scheduler.advanceBy(Math.max(GUARD_MS, firstWordsInMs(text) - SPEECH_MS));
        deliver(CALLER_ON);
        scheduler.advanceBy(SPEECH_MS);
        deliver(CALLER_OFF);
      }
      if (final) freshSince = null;
      deliver({ type: 'prompt', voicePrompt: text, last: final });
    },
    async utter(text, afterMs, forMs = SPEECH_MS) {
      const waits = callSession.gate.pending();
      const yes = waits !== null && yesNo(text, waits.subject.kind) === 'yes';
      const wordsInMs = Math.max(firstWordsInMs(text), yes ? inGoodTimeMs(text) : 0);
      await scheduler.advanceByAsync(afterMs ?? Math.max(BEFORE_ANSWER_MS, wordsInMs - forMs));
      deliver(CALLER_ON);
      await scheduler.advanceByAsync(forMs);
      deliver(CALLER_OFF);
      freshSince = null;
      deliver({ type: 'prompt', voicePrompt: text, last: true });
      await scheduler.advanceByAsync(0);
    },
    interrupt() {
      deliver({ type: 'interrupt' });
    },
    async settle(ms = 0) {
      await scheduler.advanceByAsync(0);
      if (ms > 0) await scheduler.advanceByAsync(ms);
    },
    inputMode: () => callSession.input.mode(),
    hangUp() {
      callSession.onClosed('socket');
    },
    async armReadback() {
      await scheduler.advanceByAsync(0);
      const id = callSession.gate.pending()?.utteranceId ?? null;
      if (id === null) throw new Error('No readback is in flight.');
      tracker.finish(id);
      await scheduler.advanceByAsync(GUARD_MS);
    },
    noticeListeners: () => notices.size,
    messageListeners: () => messages.size,
  };
  callSession.start();
  return harness;
}

/** Forgets what was said and called so far: the next `fresh` and `freshCalls` start from now. */
function forget(h: ConversationHarness): ConversationHarness {
  h.fresh();
  h.freshCalls();
  return h;
}

/**
 * A call of a solo demo: the welcome, then 1, with every line sent. Its caller has spoken in the demo
 * before (`spokenOnBasket`), so a test can speak, or cut into a line, with no time passing.
 */
export async function soloCall(
  options: Omit<ConversationHarnessOptions, 'start'> = {},
): Promise<ConversationHarness> {
  const h = conversationHarness({ spokenOnBasket: true, ...options });
  await h.settle();
  h.press('1');
  await h.settle();
  return forget(h);
}

/**
 * A staffed call whose facades are linked to the lane: the welcome, then 2, which connects it. Its
 * caller has spoken on the lane before, as for `soloCall`.
 */
export async function staffedCall(
  options: Omit<ConversationHarnessOptions, 'start'> = {},
): Promise<ConversationHarness> {
  const h = conversationHarness({
    spokenOnBasket: true,
    ...options,
    start: 'linked',
  });
  await h.settle();
  h.press('2');
  await h.settle();
  return forget(h);
}

/**
 * Sends a request through the keypad menu: the menu at the first item on the bill, 1 to choose it,
 * 2 to remove it, the readback heard to the end, then 1. Leaves the call in the linked context.
 */
export async function sendRemovalOfFirstItem(h: ConversationHarness): Promise<void> {
  h.press('#');
  h.press('1');
  h.press('2');
  await h.armReadback();
  h.press('1');
  await h.settle();
}

/**
 * The same with a yes, in a whole call whose playback tracker goes by the events of the platform: each
 * line is reported as played to its end before the next key, and the yes counts since its question was
 * heard. With a tracker that reports nothing no yes counts, so there is no such request. `lines` are
 * those sent so far: the first is the welcome, which a key cut off.
 */
export async function requestSentByVoice({
  h,
  lines,
  hear,
}: {
  readonly h: ConversationHarness;
  readonly lines: readonly { readonly text: string }[];
  readonly hear: (...wires: readonly Wire[]) => void;
}): Promise<void> {
  let reported = 1;
  const heard = (): void => {
    const texts = lines.slice(reported).map(({ text }) => text);
    reported = lines.length;
    if (texts.length > 0) hear(...playedOut(...texts));
  };
  heard();
  for (const key of ['#', '1', '2']) {
    h.press(key);
    await h.settle();
    heard();
  }
  await h.settle(GUARD_MS);
  await h.utter('Yes.');
  await h.settle();
  expect(h.fakes.request.open(), 'the request is sent').not.toBeNull();
  heard();
}

/* ------------------------------------------------------------------------------------------ *
 * A resolver the test scripts
 * ------------------------------------------------------------------------------------------ */

/** A resolver that answers every utterance with the resolution the test gives it, with no model. */
export interface ScriptedResolver extends Resolver {
  /** The resolution the next utterance gets. */
  next: Resolution;
  /** How many utterances were resolved. */
  calls(): number;
  /** How many times it was told to forget. */
  resets(): number;
}

export function scriptedResolver(): ScriptedResolver {
  let calls = 0;
  let resets = 0;
  const resolver: ScriptedResolver = {
    next: { kind: 'abandoned' },
    calls: () => calls,
    resets: () => resets,
    resolve(input) {
      calls += 1;
      const answer = resolver.next;
      return Promise.resolve(input.signal.aborted ? { kind: 'abandoned' } : answer);
    },
    reset() {
      resets += 1;
    },
  };
  return resolver;
}
