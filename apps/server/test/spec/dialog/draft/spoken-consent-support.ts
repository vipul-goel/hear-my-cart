import { CallHandleSchema, CallSidSchema, type Intent } from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, expect } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import {
  relayFrame,
  type RelayFrameName,
} from '../../../../../../tests/support/mock-relay-caller/frames.js';
import {
  createSpeechPlayer,
  lateEnoughMs,
  type SpeechPlayer,
} from '../../../../../../tests/support/mock-relay-caller/speech.js';
import {
  createFakeIntentProvider,
  type FakeIntentStep,
  type IntentContext,
} from '../../../../src/ai/index.js';
import { loadConfig, type AppConfig } from '../../../../src/config/index.js';
import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../../src/logging/index.js';
import { linesOfTheReading } from '../../../../src/voice/dialog/reading/in-log/test-support.js';
import { yesNo } from '../../../../src/voice/dialog/spoken/index.js';
import {
  createCallSession,
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
  type CallSession,
  type ScriptedPlaybackTracker,
} from '../../../../src/voice/session/index.js';
import { relayMessages } from '../../../../src/voice/twilio/messages/index.js';
import { BILL_READ, BILL_READ_MS, flowThatReads, type FlowThatReads } from '../reading-support.js';

/*
 * Whole calls for the tests of a spoken yes and no: the real call flow, call session, consent gate
 * and playback trackers, over fake facades, a scripted model and a fake clock. The platform's
 * frames go in, and the caller's side comes out: the words said, what was asked of the model, and
 * what was sent or withdrawn. The tests take nothing from inside the call but whether its gate is
 * armed, which decides only when the test caller speaks.
 *
 * The platform's side of speech is played on every call in the order that live calls have shown.
 * Whether a line then counts as finished is up to the call's playback tracker: `event` judges it from
 * those events, `scripted` is told by the test at the same moment, and `fail-closed` never knows.
 *
 * Every call reads its bill by itself, as a call does with nothing set (docs/FEATURES.md, F03). After
 * each test the log of each call is looked through: no line of that stood between a question and its
 * yes.
 */

export type Kind = 'draft' | 'withdrawal';
export type Mode = 'staffed' | 'solo';
export type Tracker = 'event' | 'scripted' | 'fail-closed';

export interface Setting {
  readonly kind: Kind;
  readonly mode: Mode;
  readonly tracker: Tracker;
  /** How long the model may take, when it is not what a server has with nothing set. */
  readonly modelTimeoutMs?: number;
  /**
   * True for a shopper who has nothing read by itself once the bill was read out at the link. Only for
   * them are the alerts told that they turn on: while every item is read, an alert adds nothing.
   */
  readonly readsNothing?: boolean;
}

/** Every question, on both kinds of call, with every tracker that can tell when a line has ended. */
export const SETTINGS: readonly Setting[] = (['draft', 'withdrawal'] as const).flatMap((kind) =>
  (['staffed', 'solo'] as const).flatMap((mode) =>
    (['event', 'scripted'] as const).map((tracker) => ({ kind, mode, tracker })),
  ),
);

export const DRAFTS: readonly Setting[] = SETTINGS.filter(({ kind }) => kind === 'draft');
export const WITHDRAWALS: readonly Setting[] = SETTINGS.filter(({ kind }) => kind !== 'draft');

/* ------------------------------------------------------------------------------------------ *
 * The words the caller hears, word for word
 * ------------------------------------------------------------------------------------------ */

const QUESTIONS: Readonly<Record<Kind, string>> = {
  draft: 'Instant coffee, 200 g packet. Ask the cashier to change two packets to one?',
  withdrawal: 'Do you want to withdraw your request for instant coffee?',
};
/** The sentence after the question: how to answer it. */
const HOW_TO_ANSWER: Readonly<Record<Kind, string>> = {
  draft: ' Please say yes to send it, or no to cancel it.',
  withdrawal: ' Please say yes to withdraw it, or no to keep it.',
};
/** The sentence that stands in its place when the keys are due. */
const ANSWER_KEYS = ' Say yes or no, or press 1 for yes, 2 for no.';

/** The question alone: every reading of it begins with these words, whatever sentence follows. */
export const askedBy = (kind: Kind): string => QUESTIONS[kind];
/** The question as it is read back, and with the keys after it. */
export const questionOf = (kind: Kind): string => `${QUESTIONS[kind]}${HOW_TO_ANSWER[kind]}`;
export const questionWithKeys = (kind: Kind): string => `${QUESTIONS[kind]}${ANSWER_KEYS}`;

/** The line before the question is asked again for a yes that did not count. */
export const NOT_COUNTED: Readonly<Record<Kind, string>> = {
  draft: 'Nothing was sent yet. Let me ask again.',
  withdrawal: 'Your request was not withdrawn yet. Let me ask again.',
};
/** The same for a yes that may have come too early. */
export const TOO_EARLY: Readonly<Record<Kind, string>> = {
  draft: 'That may have come too early, so nothing was sent. Let me ask again.',
  withdrawal:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
};
/** The same when it cannot be told whether the question was heard to its end. */
export const CANNOT_CONFIRM: Readonly<Record<Kind, string>> = {
  draft:
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  withdrawal:
    'I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.',
};
/** For a key before the question was heard to its end. */
export const KEY_TOO_EARLY: Readonly<Record<Kind, string>> = {
  draft: 'That key came too early, so it did not count. Nothing was sent.',
  withdrawal: 'That key came too early, so it did not count. Your request was not withdrawn.',
};
/** For a key between a reading that was cut off and the next one. */
export const KEY_AFTER_CUT: Readonly<Record<Kind, string>> = {
  draft: 'The message was interrupted, so that key did not count. Nothing was sent.',
  withdrawal:
    'The message was interrupted, so that key did not count. Your request was not withdrawn.',
};
/** After two readings of the call's own whose end it could not tell. */
export const STILL_CANNOT_TELL: Readonly<Record<Kind, string>> = {
  draft:
    'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.',
  withdrawal:
    'I still cannot tell whether you heard the whole question, so I cannot withdraw your request. You can still ask about your bill.',
};
/** Help, asked for in speech, while the question can be answered. */
export const HELP_WITH_YES =
  'You can say yes or no, or ask about your bill. To hear the keys, say, which keys.';
/**
 * The same once the call has said that it still cannot tell. No yes can count there, so none is
 * offered: only what the caller can still do.
 */
export const HELP_IN_VAIN: Readonly<Record<Kind, string>> = {
  draft:
    'You can say no to cancel your request, or ask about your bill. To hear the keys, say, which keys.',
  withdrawal:
    'You can say no to keep your request, or ask about your bill. To hear the keys, say, which keys.',
};
export const SAY_YES_OR_NO = 'Please say yes or no.';
export const SAY_AGAIN = 'I did not catch that. Please say it again.';
export const ALREADY_SENT = 'Your request was already sent. To withdraw it, ask for its status.';
/** What a no, and a 2, get. */
export const REFUSED: Readonly<Record<Kind, string>> = {
  draft: 'Request cancelled. Nothing was sent.',
  withdrawal: 'Your request was not withdrawn and is still open.',
};
export const TIMED_OUT =
  'That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.';
/** The same for each question. */
export const TIME_IS_UP: Readonly<Record<Kind, string>> = {
  draft: TIMED_OUT,
  withdrawal: 'The offer to withdraw timed out. Your request was not withdrawn.',
};

/** A line that names a key. */
export const NAMES_A_KEY = /\b(?:press|key|keypad|hash|star)\b/i;

/* ------------------------------------------------------------------------------------------ *
 * What the caller says, and what the model makes of it
 * ------------------------------------------------------------------------------------------ */

export const ASK_FOR_ONE = 'Make the coffee one.';
export const TOTAL_QUESTION = 'What is my total?';
export const STATUS_QUESTION = 'What about my request?';

export const answerWith = (intent: Intent, delayMs = 0): FakeIntentStep => ({
  kind: 'intent',
  intent,
  delayMs,
});

const UNSUPPORTED = answerWith({ kind: 'unsupported' });

/** A change of the instant coffee to one, with the reference the call gave the model for it. */
function coffeeToOne(context: IntentContext): FakeIntentStep {
  const coffee = context.candidates.find(({ label }) => /instant coffee/i.test(label));
  if (coffee === undefined) return answerWith({ kind: 'clarify' });
  return answerWith({ kind: 'quantityDraft', ref: coffee.ref, absoluteQuantity: 1 });
}

/** The words as the replies are looked up: lower case, without punctuation. */
const lookup = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/* ------------------------------------------------------------------------------------------ *
 * The call
 * ------------------------------------------------------------------------------------------ */

/** The guard window of the configuration these calls have. */
export const GUARD_MS = configuration().timing.consentGuardMs;
/** How long the caller speaks: longer than the 50 ms a sign has to come before the words to count. */
export const SPOKEN_MS = 750;
/** From the arming of the gate on: a beginning counts from here. */
export const FIRST_START_MS = 300;
/** So long after other words a report of a beginning counts. Sooner it can belong to those words. */
export const AFTER_WORDS_MS = 2_520;
function configuration(modelTimeoutMs?: number): AppConfig {
  const env = modelTimeoutMs === undefined ? {} : { MODEL_TIMEOUT_MS: String(modelTimeoutMs) };
  // Built at run time: a well-formed session secret, never a real one.
  const loaded = loadConfig(env, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('The default configuration was refused.');
  return loaded.config;
}

/** The handle of every call here: each has a log of its own. */
const HANDLE = CallHandleSchema.parse('spokenanswercall');
/** The log of each call of the running test, with the lines that the call has said. */
const captures: { readonly capture: LineCapture; readonly lines: readonly string[] }[] = [];

afterEach(() => {
  for (const { capture, lines } of captures.splice(0)) {
    const logged = capture.textWithoutLoggerNumbers();
    expect(KEYPAD_CHARACTER.test(logged), 'a log line holds a keypad character').toBe(false);
    // It throws when the bill was read between a question and its yes.
    const inTheLog = linesOfTheReading(capture.records(), HANDLE);
    expect(inTheLog.length, 'the log has every line that was said').toBe(lines.length);
  }
});

export class WholeCall {
  readonly scheduler: FakeScheduler = createFakeScheduler(1_000_000);
  readonly fakes: FakeFacades;
  readonly session: CallSession;
  readonly player: SpeechPlayer;
  readonly capture = createLineCapture();
  /** Everything that was put to the model, oldest first. */
  readonly asked: string[] = [];
  /**
   * A sentence that is heard out takes no longer than this. For a call that says a lot, where the
   * request waits for its answer for 45 seconds in all.
   */
  sentenceMs = Number.POSITIVE_INFINITY;
  readonly #replies = new Map<string, (context: IntentContext) => FakeIntentStep>();
  readonly #flow: FlowThatReads;
  readonly #lines: string[] = [];
  readonly #sentAt: number[] = [];
  readonly #scripted: ScriptedPlaybackTracker | null;
  #finished = 0;
  /** When the last finished words came. */
  #wordsAt = Number.NEGATIVE_INFINITY;
  #seen = 0;
  /** The next frame of the player with this type is followed by a platform error at once. */
  #errorAfter: 'dtmf' | 'interrupt' | null = null;

  constructor(tracker: Tracker, mode: Mode, modelTimeoutMs?: number) {
    captures.push({ capture: this.capture, lines: this.#lines });
    const { scheduler } = this;
    const config = configuration(modelTimeoutMs);
    const logger = createLogger({ level: 'trace', destination: this.capture.destination }).child({
      call: HANDLE,
    });
    this.fakes = createFakeFacades({
      clock: scheduler,
      call: HANDLE,
      start: mode === 'staffed' ? 'linked' : 'unpaired',
    });
    const parts = { config, logger, clock: scheduler, scheduler };
    const intents = createFakeIntentProvider({
      ...parts,
      timeoutMs: config.timing.modelTimeoutMs,
      fallback: (context) => {
        this.asked.push(context.utterance);
        return (this.#replies.get(lookup(context.utterance)) ?? (() => UNSUPPORTED))(context);
      },
    });
    this.#flow = flowThatReads({ ...parts, call: HANDLE, intents, facades: this.fakes });
    this.#scripted = tracker === 'scripted' ? createScriptedPlaybackTracker() : null;
    let open = true;
    const lines = this.#lines;
    const sentAt = this.#sentAt;
    this.session = createCallSession({
      ...parts,
      // Built at run time: a well-formed identifier, never a real one.
      call: { handle: HANDLE, callSid: CallSidSchema.parse('CA' + 'e'.repeat(32)) },
      port: {
        get open() {
          return open;
        },
        send(message) {
          if (open && message.type === 'text') {
            lines.push(message.token);
            sentAt.push(scheduler.now());
          }
          return open;
        },
        close() {
          open = false;
        },
      },
      messages: relayMessages,
      timing: config.timing,
      tracker:
        this.#scripted ??
        (tracker === 'event'
          ? createEventPlaybackTracker({ clock: scheduler, logger })
          : createFailClosedPlaybackTracker()),
      flow: this.#flow.flow,
      readAnswer: yesNo,
    });
    this.player = createSpeechPlayer({
      lines: () => lines,
      send: (frame) => {
        this.#deliver(frame);
        if (this.#errorAfter === null || frame['type'] !== this.#errorAfter) return;
        this.#errorAfter = null;
        if (frame['type'] === 'interrupt') this.#cutOff();
        this.#deliver(relayFrame('error', { description: 'made up' }));
      },
      sync: () => this.pass(0),
    });
  }

  #deliver(frame: Readonly<Record<string, unknown>>): void {
    const message = relayMessages.parseInbound(JSON.stringify(frame));
    if (message.type === 'setup') throw new Error('A set-up message never reaches a session.');
    if (message.type === 'prompt' && message.final) this.#wordsAt = this.now();
    this.session.onMessage(message);
  }

  now(): number {
    return this.scheduler.now();
  }

  /** Lets time pass, and what is waiting for the model be worked out. Arrow: it is handed around. */
  readonly pass = async (ms: number): Promise<void> => {
    await this.scheduler.advanceByAsync(0);
    if (ms > 0) await this.scheduler.advanceByAsync(ms);
  };

  /** The model's answer to these words from now on. */
  reply(words: string, step: FakeIntentStep | ((context: IntentContext) => FakeIntentStep)): void {
    this.#replies.set(lookup(words), typeof step === 'function' ? step : () => step);
  }

  /** Nothing of the bill is read by itself from now on. The call says so, and that is heard. */
  async readsNoMore(): Promise<void> {
    this.#flow.reads('nothing');
    await this.hearOut();
  }

  /** What was said since the last look. */
  heard(): string[] {
    const fresh = this.#lines.slice(this.#seen);
    this.#seen = this.#lines.length;
    return fresh;
  }

  /** The same, without what the call read of its bill by itself. */
  heardBesideTheBill(): string[] {
    const from = this.#seen;
    const read = linesOfTheReading(this.capture.records(), HANDLE);
    return this.heard().filter((_, index) => read[from + index] !== true);
  }

  /** Every line of the call, oldest first. */
  lines(): readonly string[] {
    return this.#lines;
  }

  /** The same with the time at which each was sent. */
  timedLines(): readonly { readonly text: string; readonly at: number }[] {
    return this.#lines.map((text, index) => ({ text, at: this.#sentAt[index] ?? Number.NaN }));
  }

  /** One frame of the platform, now. */
  async frame(name: RelayFrameName, values: Readonly<Record<string, string>> = {}): Promise<void> {
    this.#deliver(relayFrame(name, values));
    await this.pass(0);
  }

  /** Frames that arrive in one instant, with nothing said in between. */
  async together(
    ...frames: readonly (readonly [RelayFrameName, Readonly<Record<string, string>>])[]
  ): Promise<void> {
    for (const [name, values] of frames) this.#deliver(relayFrame(name, values));
    await this.pass(0);
  }

  /**
   * One frame that arrives so many milliseconds from now, once time is let pass: after the timers of
   * the call that were set before for that instant, and before anything they set for it.
   */
  later(ms: number, name: RelayFrameName, values: Readonly<Record<string, string>>): void {
    this.scheduler.schedule(ms, () => {
      this.#deliver(relayFrame(name, values));
    });
  }

  async press(keys: string): Promise<void> {
    for (const digit of keys) await this.frame('dtmf', { digit });
  }

  /**
   * A key cuts off what plays, and a platform error comes right after the key or right after the
   * interrupt that ends the report of the cut. All of it arrives before the call says anything.
   */
  async cutWithKeyAndError(key: string, after: 'key' | 'interrupt'): Promise<void> {
    this.#errorAfter = after === 'key' ? 'dtmf' : 'interrupt';
    await this.player.cutWithKey(key, { pass: this.pass, answered: 'after-interrupt' });
    if (this.#errorAfter !== null) throw new Error('No platform error was sent.');
  }

  /** The words alone, now: the platform gives no sign of when the caller began. */
  async words(text: string): Promise<void> {
    await this.frame('promptFinal', { text });
  }

  /** The caller speaks in silence: the event that speech begins, a while, and the words. */
  async speak(text: string): Promise<void> {
    await this.speaksUpToWords();
    await this.words(text);
  }

  /** The same up to the words, which are still to come. */
  async speaksUpToWords(): Promise<void> {
    await this.frame('callerSpeaking', { state: 'on' });
    await this.pass(SPOKEN_MS);
    await this.frame('callerSpeaking', { state: 'off' });
  }

  /** Everything said so far is played to its end, with what comes meanwhile. */
  async hearOut(): Promise<void> {
    await this.pass(0);
    if (this.player.unheard().length === 0) return;
    await this.player.playOut({ pass: (ms) => this.pass(Math.min(ms, this.sentenceMs)) });
    this.#finish();
    await this.pass(0);
  }

  #finish(): void {
    if (this.#scripted === null) return;
    const sent = this.#scripted.sent();
    for (const { id } of sent.slice(this.#finished)) this.#scripted.finish(id);
    this.#finished = sent.length;
  }

  /** The tracker that has to be told learns that what was sent and not heard out was cut off. */
  #cutOff(): void {
    if (this.#scripted === null) return;
    const sent = this.#scripted.sent();
    for (const { id } of sent.slice(this.#finished)) this.#scripted.interrupt(id);
    this.#finished = sent.length;
  }

  /** So long the caller says nothing. Every line that comes is played to its end. */
  async silence(ms: number): Promise<void> {
    const until = this.now() + ms;
    while (this.now() < until) {
      if (this.player.unheard().length > 0) await this.hearOut();
      else await this.pass(Math.min(100, until - this.now()));
    }
  }

  gate(): 'none' | 'reading' | 'armed' {
    const state = this.session.gate.pending()?.state;
    if (state === undefined) return 'none';
    return state === 'armed' ? 'armed' : 'reading';
  }

  /**
   * Everything is heard to its end until the gate has just armed on the last line said. A reading
   * whose end the call cannot tell is read again after some 20 seconds, so it can take two of them.
   */
  async untilArmed(): Promise<void> {
    const until = this.now() + 40_000;
    while (this.now() < until) {
      if (this.player.unheard().length > 0) await this.hearOut();
      else if (this.gate() === 'armed') return;
      else await this.pass(10);
    }
    throw new Error(`The gate did not arm. Said last: ${this.#lines.slice(-3).join(' | ')}`);
  }

  /**
   * Time passes until these words can be begun so that they count. The gate has armed or the line was
   * sent just now: a yes has to come late enough after that, and the report of its beginning not too
   * soon after the caller's last words. The first words on a bill have to come late enough too. Other
   * words are taken up whenever they were begun.
   */
  async untilBeginningCounts(text: string): Promise<void> {
    const first = this.#wordsAt === Number.NEGATIVE_INFINITY;
    if (!first && yesNo(text, 'draft') !== 'yes') {
      await this.pass(FIRST_START_MS);
      return;
    }
    const afterLast = this.#wordsAt + AFTER_WORDS_MS - this.now();
    await this.pass(Math.max(FIRST_START_MS, afterLast, lateEnoughMs(text) - SPOKEN_MS));
  }

  /** The caller answers as soon as an answer can count. */
  async answer(text: string): Promise<void> {
    await this.untilBeginningCounts(text);
    await this.speak(text);
  }

  /** How often a request was sent, and how often one was withdrawn: successful or not. */
  sent(): number {
    return this.fakes.calls.filter(({ method }) => method === 'request.submit').length;
  }

  withdrawn(): number {
    return this.fakes.calls.filter(({ method }) => method === 'request.withdraw').length;
  }
}

/** A call whose question is being read back, or has been. */
export class QuestionCall extends WholeCall {
  readonly kind: Kind;
  readonly mode: Mode;
  /** Whether the call has the default tracker, which never says that a line has finished. */
  readonly knowsNoEnd: boolean;
  readonly #readsNothing: boolean;
  #sentBefore = 0;
  #withdrawnBefore = 0;

  constructor({ kind, mode, tracker, modelTimeoutMs, readsNothing = false }: Setting) {
    super(tracker, mode, modelTimeoutMs);
    this.kind = kind;
    this.mode = mode;
    this.knowsNoEnd = tracker === 'fail-closed';
    this.#readsNothing = readsNothing;
    this.reply(ASK_FOR_ONE, coffeeToOne);
    this.reply(TOTAL_QUESTION, answerWith({ kind: 'query', field: 'total' }));
    this.reply(STATUS_QUESTION, answerWith({ kind: 'query', field: 'status' }));
    this.reply('Help.', answerWith({ kind: 'help' }));
  }

  /** The whole reading, with the sentence on how to answer. */
  get question(): string {
    return questionOf(this.kind);
  }

  /** The question alone, to look for in a line: it is in every reading, with the keys or without. */
  get asks(): string {
    return askedBy(this.kind);
  }

  get withKeys(): string {
    return questionWithKeys(this.kind);
  }

  /**
   * The call has its bill, and what it says of it by itself was heard: that it has one, each item and
   * the total. Nothing more is said until something happens.
   */
  async linked(): Promise<void> {
    this.session.start();
    await this.pass(0);
    // The demo starts here with 1. A linked call goes on to its bill with 2.
    await this.press(this.mode === 'solo' ? '1' : '2');
    await this.#hearBillOut();
    await this.pass(3_000);
    if (!this.#readsNothing) return;
    await this.readsNoMore();
    await this.pass(3_000);
  }

  /** The bill is read out to its total, and every line is played to its end as it comes. */
  async #hearBillOut(): Promise<void> {
    const until = this.now() + BILL_READ_MS;
    while (this.lines().at(-1) !== BILL_READ.at(-1)) {
      if (this.now() > until) throw new Error('The bill was not read out.');
      if (this.player.unheard().length > 0) await this.hearOut();
      else await this.pass(100);
    }
    await this.hearOut();
    expect(this.lines().slice(-BILL_READ.length), 'the bill, read out').toEqual(BILL_READ);
  }

  /** The question was sent, and nothing of it has been played. */
  async ask(): Promise<void> {
    await this.linked();
    await this.askAnew();
  }

  /** Asks for the change again, on a call with nothing pending. Then as `ask`. */
  async askAnew(): Promise<void> {
    await this.pass(3_000);
    if (this.kind === 'draft') {
      await this.draftRead();
      return;
    }
    await this.openRequest();
    this.heard();
    await this.press('6');
    await this.pass(0);
    // Whether the question ends there is a matter of its own test: this only says that it is asked.
    expect(this.heard().at(-1), 'the offer to withdraw').toContain(this.asks);
    this.#withdrawnBefore = this.withdrawn();
  }

  async draftRead(): Promise<void> {
    await this.speak(ASK_FOR_ONE);
    await this.pass(0);
    expect(this.heard().at(-1), 'the request is read back').toContain(askedBy('draft'));
    this.#sentBefore = this.sent();
    this.#withdrawnBefore = this.withdrawn();
  }

  /**
   * The confirmation was given just now: its outcome is heard. A request that was sent reaches the
   * cashier's screen meanwhile.
   */
  async hearOutcome(): Promise<void> {
    await this.hearOut();
    const last = this.fakes.requests.sent().at(-1);
    if (last?.status === 'QUEUED') {
      this.fakes.requests.update(last.requestId, { status: 'DELIVERED' });
    }
    await this.pass(1_000);
    await this.hearOut();
  }

  /**
   * One fresh yes to the question just heard. When another line was said since the question, as the
   * one for a key that came too early is, a first yes gets the question again and does nothing.
   */
  async freshYes(): Promise<void> {
    await this.untilArmed();
    if (this.lines().at(-1)?.includes(this.asks) !== true) {
      await this.answer('Yes.');
      this.expectNothing('a yes after another line');
      expect(this.lines().at(-1)).toContain(this.asks);
      await this.untilArmed();
    }
    await this.answer('Yes.');
  }

  /** The cashier declines the open request, so that the next one can be asked for. */
  async declineOpen(): Promise<void> {
    const open = this.fakes.requests.sent().at(-1);
    if (open === undefined) throw new Error('No request was sent.');
    this.fakes.requests.update(open.requestId, { status: 'DECLINED', decision: 'declined' });
    await this.silence(3_000);
  }

  /** A request on the cashier's screen, sent with 1. */
  private async openRequest(): Promise<void> {
    const open = this.fakes.requests.sent().find(({ status }) => status === 'DELIVERED');
    if (open !== undefined) return;
    if (this.knowsNoEnd) this.#placeRequest();
    else {
      await this.draftRead();
      await this.untilArmed();
      await this.press('1');
    }
    await this.hearOutcome();
    this.#sentBefore = this.sent();
  }

  /**
   * A request of this call that is open already. A call that never knows whether a question was heard
   * cannot send one, so it is placed as if it had been sent before.
   */
  #placeRequest(): void {
    const coffee = this.fakes.register.line('COF-I');
    if (coffee === null) throw new Error('No instant coffee is on the bill.');
    const made = this.fakes.draft.create(coffee.lineId, { kind: 'setQuantity', quantity: 1 });
    if (!made.ok) throw new Error(`The request was refused: ${made.error}`);
    const { draft } = made.value;
    const placed = this.fakes.request.submit({
      id: 'placed-before',
      call: this.fakes.callHandle,
      subject: { kind: 'draft', draftId: draft.draftId },
      targetVersion: draft.lineVersion,
      state: 'consumed',
    });
    if (!placed.ok) throw new Error(`The request was refused: ${placed.error}`);
  }

  /** How many requests were sent and withdrawn since the question was asked. */
  #done(): readonly [number, number] {
    return [this.sent() - this.#sentBefore, this.withdrawn() - this.#withdrawnBefore];
  }

  /** Nothing was sent or withdrawn since the question was asked. */
  expectNothing(why = 'nothing was sent or withdrawn'): void {
    expect(this.#done(), why).toEqual([0, 0]);
  }

  /** What the question asks for was done exactly once, and nothing else. */
  expectOnce(): void {
    expect(this.#done(), 'exactly once').toEqual(this.kind === 'draft' ? [1, 0] : [0, 1]);
    const status = this.fakes.requests.sent().at(-1)?.status;
    if (this.kind === 'withdrawal') expect(status).toBe('WITHDRAWN');
    else expect(status).not.toBe('WITHDRAWN');
  }
}

/** The question was sent just now, and nothing of it has been played. */
export async function asking(setting: Setting): Promise<QuestionCall> {
  const call = new QuestionCall(setting);
  await call.ask();
  return call;
}

/** The question was heard to its end, and the gate has just armed. */
export async function armed(setting: Setting): Promise<QuestionCall> {
  const call = await asking(setting);
  await call.untilArmed();
  expect(call.heard()).toEqual([]);
  return call;
}

/**
 * A call that has just said that it still cannot tell, after a yes to each of three readings. None of
 * them counted, so from the second on the question has its keys. The
 * default tracker knows the end of none. The one that goes by the platform's events loses it here to
 * a platform error in the middle of each reading, and can tell the end of the next one.
 */
export async function askingInVain(setting: Setting): Promise<QuestionCall> {
  const call = await asking(setting);
  for (let reading = 1; reading <= 3; reading += 1) {
    if (setting.tracker === 'fail-closed') {
      await call.hearOut();
      await call.pass(2_000);
    } else {
      // No longer than it takes: the request waits for its answer for 45 seconds in all.
      await call.player.startPlaying({ pass: call.pass });
      await call.frame('error', { description: 'made up' });
    }
    await call.speak('Yes.');
    // An error may have the line that it hit said again before the yes.
    const said = call.heard();
    const cannotConfirm = CANNOT_CONFIRM[setting.kind];
    if (reading === 1) expect(said.slice(-2)).toEqual([cannotConfirm, call.question]);
    else if (reading === 2) expect(said.slice(-2)).toEqual([cannotConfirm, call.withKeys]);
    else expect(said.at(-1)).toBe(STILL_CANNOT_TELL[setting.kind]);
  }
  call.expectNothing('three yeses');
  return call;
}

export const titleOf = ({ kind, mode, tracker }: Setting): string =>
  `a ${kind}, ${mode} call, ${tracker} tracker`;

/** For `describe.each`: the title first, then the setting. */
export const titledSettings = (settings: readonly Setting[] = SETTINGS) =>
  settings.map((setting) => [titleOf(setting), setting] as const);
