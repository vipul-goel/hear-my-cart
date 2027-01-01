import {
  CommandIdSchema,
  RequestSchema,
  type CallHandle,
  type Intent,
  type IntentRef,
  type LineRequest,
  type Request,
  type Sku,
} from '@hear-my-cart/contracts';
import { toPaise } from '@hear-my-cart/domain/money';
import { DRAFT_EXPIRY_MS } from '@hear-my-cart/domain/requests';
import {
  MAX_UTTERANCE_LENGTH,
  redactForModel,
  type FakeIntentProvider,
  type FakeIntentStep,
  type IntentContext,
} from '@hear-my-cart/server/ai';
import type { AppConfig } from '@hear-my-cart/server/config';
import type { DraftFacts, LineDraftFacts, LineFacts } from '@hear-my-cart/server/voice/dialog';
import type { ScriptedPlaybackTracker, SentUtterance } from '@hear-my-cart/server/voice/session';
import { amountInWords } from '@hear-my-cart/server/voice/templates';
import { afterEach, expect } from 'vitest';

import { lineChange } from '../../../../apps/server/src/services/requests/test-support.js';
import {
  apartFromTheReading,
  linesOfTheReading,
  type SaidApart,
} from '../../../../apps/server/src/voice/dialog/reading/in-log/test-support.js';
import {
  BILL_READ,
  READS_NOTHING,
  callsThatRead,
} from '../../../../apps/server/test/spec/dialog/reading-support.js';
import {
  createFakeFacades,
  type FakeFacadeCall,
  type FakeFacades,
} from '../../../support/fake-facade/index.js';
import {
  createScriptedVoiceApp,
  waitToSpeakMs,
  type RelayCall,
  type ScriptedVoiceApp,
} from '../../../support/mock-relay-caller/index.js';
import {
  DIGIT_CALL_SID,
  LOCAL_VALUES,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  expectCleanLog,
  flush,
  localVoiceEnv,
  watchLog,
} from '../voice-call.js';

/*
 * Whole phone conversations for the integration tests: the real signed webhook and relay socket,
 * the real call session and the full call flow, over fake facades in place of the services. Each
 * call starts unpaired. Pressing 1 at the welcome starts a solo demo through the fake session
 * facade over the sample basket: instant coffee 2, rice 1, bread 1 and tea 1. Filter coffee is in
 * the catalog only. The test then does what the register and the cashier would do, through the
 * fake's controls.
 *
 * The call reads its bill by itself: all of it as the demo starts, and then every change (F03). What it
 * reads so is told apart by the log of the call, and `call.utterances()` leaves it out, since these
 * tests are about what the call says to its caller. None of it may stand between a question and its
 * yes, which every look at the lines checks, and the end of each test. A test of alerts is about a
 * shopper who has turned the reading off (`readsNothing`): while every change is read, an alert
 * about it adds nothing.
 *
 * Time moves only when a test lets it. A readback counts as played only when the test says so
 * through the call's scripted playback tracker, so a fresh 1 is a 1 pressed after the test has
 * finished the readback and let the guard window pass.
 *
 * The language model is the app's scriptable fake. Candidate references are short-lived and their
 * order is the call's own choice, so each reply is written as a function of what the call sent:
 * it finds an item's reference by the item's label. An utterance that reaches the model with no
 * reply in the test is answered as unavailable, and fails the test afterwards.
 *
 * Checks of what is said hold whatever the exact wording, because the documents fix only some
 * lines: they look for the item, the counts, the keys and the amounts. An amount is looked for as
 * the amount formatter writes it. After each test, every conversation is checked for drafts that
 * were never read back, model questions with no reply, and log lines that hold what the caller
 * said or any other value of the call.
 */

export type Timing = AppConfig['timing'];

/** The item the sample basket has two of, as the call names it. */
export const COFFEE = 'instant coffee';

/** A change of the coffee to one, as a caller asks for it. */
export const MAKE_COFFEE_ONE = 'ask them to make the coffee one';

/** What the line being played had reached when the caller cut in: sent with each interrupt. */
export const SPOKEN_SO_FAR = 'Ask the cashier to';

/** How long one caller utterance over speech lasts, from the interrupt to the final prompt. */
export const UTTERANCE_MS = 800;

/** The `config` messages that pause and resume interruption by speech. */
export const PAUSE_CONFIG = { type: 'config', session: { interruptible: 'dtmf' } };
export const RESUME_CONFIG = { type: 'config', session: { interruptible: 'any' } };

/** The form of a repeated quantity: "Two packets are on the register". */
export const TWO_PACKETS_ON_THE_REGISTER = /\btwo packets\b.*\bon the register\b/i;

/** Words that would diagnose a mistake instead of stating what the register shows. */
export const DIAGNOSIS =
  /\b(?:mistakes?|mistaken|errors?|wrong|duplicates?|duplicated|double|twice|accident\w*)\b/i;

/** Words that state an amount of money. */
export const MONEY = /\b(?:rupees?|paise|paisa)\b|₹/i;

/** A clarifying question. */
export const CLARIFYING = /\?|\bwhich\b/i;

/**
 * The end of a readback, and of an offer to withdraw: its question and one sentence on how to answer
 * it. From the second answer in a row that the call did not understand on, that sentence has the keys.
 */
const QUESTION_AT_THE_END =
  /(?:^|[.?!] )(?:Ask the cashier (?:to change [^.?!]+ to [^.?!]+|to remove this item from the bill|for a (?:price|discount) review of this item)\? (?:Please say yes to send it, or no to cancel it\.|Say yes or no, or press 1 for yes, 2 for no\.)|Do you want to withdraw your request(?: for [^.?!]+)?\? (?:Please say yes to withdraw it, or no to keep it\.|Say yes or no, or press 1 for yes, 2 for no\.))$/;

/* ------------------------------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------------------------------ */

function escapeForPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A pattern that finds a phrase as whole words, ignoring case and spacing. */
export function wholeWords(phrase: string): RegExp {
  const words = phrase.trim().split(/\s+/).map(escapeForPattern);
  return new RegExp(`(?<![\\p{L}\\p{N}])${words.join('\\s+')}(?![\\p{L}\\p{N}])`, 'iu');
}

/** The text in lower case with every run of spaces made one space. */
export function normalised(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** The sentences of a text. */
export function sentences(text: string): string[] {
  return text
    .trim()
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => sentence.length > 0);
}

/** An amount in paise as the call speaks it. */
export function inWords(paise: number): string {
  const amount = toPaise(paise);
  if (!amount.ok) throw new RangeError(`Not an amount of paise: ${String(paise)}.`);
  return amountInWords(amount.value);
}

/** True when the text states the amount, as the call speaks amounts. */
export function saysAmount(text: string, paise: number): boolean {
  return normalised(text).includes(normalised(inWords(paise)));
}

/** A pattern that finds a key as the call says it: a digit alone, "star", or "hash". */
export function keyNamed(key: string): RegExp {
  if (key === '*') return wholeWords('star');
  if (key === '#') return /\b(?:hash|pound)\b/i;
  return new RegExp(`(?<![\\p{N}])${escapeForPattern(key)}(?![\\p{N}])`, 'u');
}

/** Fails unless the text names every key given. */
export function expectKeysNamed(text: string, keys: readonly string[], what: string): void {
  for (const key of keys) expect(text, `${what} names the key ${key}`).toMatch(keyNamed(key));
}

/** The spoken names of the items of the sample basket. */
export const BASKET_ITEMS = [COFFEE, 'rice', 'bread', 'tea'] as const;

/**
 * Fails unless what was said offers an item of the bill with the keys to choose it and to move to
 * the next item: the item list of the keypad menu (FEATURES 6.2 and 6.4, EC-PAUSE-21). The order
 * of the items is not fixed by the documents.
 */
export function expectItemOffered(spoken: readonly string[]): void {
  const text = spoken.join(' ');
  expect(
    BASKET_ITEMS.some((item) => wholeWords(item).test(text)),
    'the menu offers an item of the bill',
  ).toBe(true);
  expectKeysNamed(text, ['1', '2'], 'the item list');
}

/**
 * Fails unless the text is a readback: it names the item, says each count given as a word, and it
 * ends with its question (FEATURES 6.5).
 */
export function expectReadback(
  text: string,
  expected: { readonly item: string; readonly counts?: readonly string[] },
): void {
  expect(text, 'the readback names the item').toMatch(wholeWords(expected.item));
  for (const count of expected.counts ?? []) {
    expect(text, `the readback says "${count}"`).toMatch(wholeWords(count));
  }
  expect(text, 'the readback ends with its question').toMatch(QUESTION_AT_THE_END);
}

/** What the call says when words came to nothing, word for word: the keys only the second time. */
const RECOVERY_PROMPTS = {
  first: "Sorry, I didn't catch that. Please say it again.",
  'second in a row':
    "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.",
} as const;

/**
 * Fails unless what was said is the recovery prompt of a first failure, or of a second one in a row,
 * and nothing else. "One moment." may come before it.
 */
export function expectRecoveryPrompt(
  spoken: readonly string[],
  time: keyof typeof RECOVERY_PROMPTS,
): void {
  expect(
    spoken.filter((line) => line !== 'One moment.'),
    'the recovery prompt',
  ).toEqual([RECOVERY_PROMPTS[time]]);
}

/** Negations and words for changing a setting, for the pause message. */
const NEGATION = /\b(?:cannot|can['’]t|can not|unable)\b/i;
const CHANGING = /\b(?:chang\w*|switch\w*|turn\w*)\b/i;

/**
 * Fails unless one of the texts is the pause message: it says that the microphone may still send
 * audio to the speech providers, and that alerts cannot be changed while speech is paused
 * (FEATURES 6.7, EC-PAUSE-01).
 */
export function expectPauseMessage(texts: readonly string[]): void {
  const microphone = wholeWords('microphone');
  const message = texts.find((text) => microphone.test(text));
  expect(message, 'the pause message names the microphone').toBeDefined();
  const text = message ?? '';
  expect(text, 'the pause message names the speech providers').toMatch(
    wholeWords('speech providers'),
  );
  expect(
    sentences(text).some(
      (sentence) =>
        /\balerts?\b/i.test(sentence) && NEGATION.test(sentence) && CHANGING.test(sentence),
    ),
    'the pause message says that alerts cannot be changed while speech is paused',
  ).toBe(true);
}

/* ------------------------------------------------------------------------------------------ *
 * The language model
 * ------------------------------------------------------------------------------------------ */

/** How the model answers one question, given what the call sent it. */
export type ModelReply = (context: IntentContext) => FakeIntentStep;

export interface ReplyTiming {
  /** How long the model takes to answer, on the app's scheduler. */
  readonly delayMs?: number;
}

/** The test's side of the app's one intent provider. */
export interface TestModel {
  /** Answers every later question with these words, ignoring case, spacing and punctuation. */
  answer(utterance: string, reply: ModelReply): void;
  /** Answers every question that has no reply of its own. */
  answerEverything(reply: ModelReply): void;
  /** Everything the call sent the model, oldest first. */
  readonly contexts: readonly IntentContext[];
  /** Utterances the call sent the model that had no reply in the test. */
  readonly unanswered: readonly string[];
  /** How many questions the call asked the model. */
  readonly calls: number;
}

function wordsOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const UNAVAILABLE: FakeIntentStep = { kind: 'failure', failure: 'unavailable' };

/**
 * Puts the test's replies in front of the provider. Each reply is built from the context of the
 * question and queued just before the provider takes it: the fake takes its step synchronously,
 * inside `propose`, so the step queued is the step this question gets. A step left over by a
 * question the provider refused before asking (its turn was already over) is dropped first.
 * Everything else about the question (the timeout, the validation, the log line) is the
 * provider's own.
 */
function scriptModel(intents: FakeIntentProvider): TestModel {
  const replies = new Map<string, ModelReply>();
  const contexts: IntentContext[] = [];
  const unanswered: string[] = [];
  let fallback: ModelReply | null = null;

  const propose = intents.propose.bind(intents);
  intents.propose = (context, signal) => {
    contexts.push(context);
    const reply = replies.get(wordsOf(context.utterance)) ?? fallback;
    if (reply === null) unanswered.push(context.utterance);
    intents.clearScript();
    intents.script(context.utterance, reply === null ? UNAVAILABLE : reply(context));
    return propose(context, signal);
  };

  return {
    answer(utterance, reply) {
      replies.set(wordsOf(redactForModel(utterance, MAX_UTTERANCE_LENGTH)), reply);
    },
    answerEverything(reply) {
      fallback = reply;
    },
    contexts,
    unanswered,
    get calls() {
      return intents.calls;
    },
  };
}

/** True when the call sent these words to the model, ignoring case, spacing and punctuation. */
export function modelWasAsked(conversation: Conversation, utterance: string): boolean {
  const words = wordsOf(redactForModel(utterance, MAX_UTTERANCE_LENGTH));
  return conversation.model.contexts.some((context) => wordsOf(context.utterance) === words);
}

/** The references of every candidate whose label names the item. */
export function refsNaming(context: IntentContext, item: string): IntentRef[] {
  const pattern = wholeWords(item);
  return context.candidates
    .filter((candidate) => pattern.test(candidate.label))
    .map((candidate) => candidate.ref);
}

/**
 * A reply about one item: the intent `build` makes for the one candidate that names the item, or
 * a clarification when no candidate or more than one does, as an honest model would answer.
 */
export function aboutItem(
  item: string,
  build: (ref: IntentRef) => Intent,
  timing: ReplyTiming = {},
): ModelReply {
  return (context) => {
    const [ref, ...others] = refsNaming(context, item);
    const intent: Intent =
      ref !== undefined && others.length === 0 ? build(ref) : { kind: 'clarify' };
    return { kind: 'intent', intent, ...timing };
  };
}

/** A reply with this intent, whatever was asked. */
export function replyWith(intent: Intent, timing: ReplyTiming = {}): ModelReply {
  return () => ({ kind: 'intent', intent, ...timing });
}

/** A reply with any value at all, validated as a model reply is. */
export function replyRaw(build: (context: IntentContext) => unknown): ModelReply {
  return (context) => ({ kind: 'raw', value: build(context) });
}

/** A reply that comes a second after the model timeout: the question times out. */
export function timesOut(timing: Timing, intent: Intent = { kind: 'unsupported' }): ModelReply {
  return replyWith(intent, { delayMs: timing.modelTimeoutMs + 1000 });
}

/** A reference that was not among the candidates sent. */
export function outsideRef(context: IntentContext): IntentRef {
  const taken = new Set(context.candidates.map((candidate) => candidate.ref));
  for (let index = 1; ; index += 1) {
    const ref = `r${String(index)}`;
    if (!taken.has(ref)) return ref;
  }
}

/* ------------------------------------------------------------------------------------------ *
 * A conversation
 * ------------------------------------------------------------------------------------------ */

export interface Conversation {
  readonly app: ScriptedVoiceApp;
  /** The call. Its `utterances` leaves out what the call read of its bill by itself. */
  readonly call: RelayCall;
  /** Every line of the call, also those that it read of its bill by itself. */
  readonly everyLine: () => readonly string[];
  /** What the call has read of its bill by itself. */
  readonly read: () => readonly string[];
  /** Turns the reading of the bill off. Null for a caller who leaves it on (`DialOptions`). */
  readonly readNoMore: (() => void) | null;
  /** The name of the call in the log. */
  readonly handle: CallHandle;
  /** The facades the call runs over, and the test's controls of the register and the cashier. */
  readonly fake: FakeFacades;
  /** The call's scripted playback tracker. */
  readonly tracker: ScriptedPlaybackTracker;
  readonly model: TestModel;
  readonly timing: Timing;
  /** The one-use relay token of the call. */
  readonly relayToken: string;
  /** Everything the caller said, in order. */
  readonly said: string[];
  /** The ids of the utterances the caller spoke over: they were cut off and never finish. */
  readonly cutOff: Set<string>;
}

const apps = new Set<ScriptedVoiceApp>();
const conversations: Conversation[] = [];

/**
 * Registers what runs after each test of a file: it hangs up every call, closes every app, and
 * checks every conversation the test had and the log of every app.
 */
export function endConversationsAfterEach(): void {
  afterEach(async () => {
    closeCallers();
    const ended = conversations.splice(0);
    await Promise.all([...apps].map((app) => app.close()));
    apps.clear();
    try {
      for (const conversation of ended) checkConversation(conversation);
    } finally {
      // The strict keypad check of every app this test created, after the apps have closed.
      checkWatchedLogs();
    }
  });
}

function checkConversation(conversation: Conversation): void {
  expect(
    conversation.model.unanswered,
    'every utterance the call sent to the model had a reply in the test',
  ).toEqual([]);
  expectEveryDraftReadBack(conversation);
  // It fails when a line of the reading was sent between a question and its yes.
  linesOfTheReading(conversation.app.capture.records(), conversation.handle);
  if (conversation.readNoMore !== null) {
    expect(conversation.read(), 'nothing is read once that is turned off').toEqual(BILL_READ);
  }
  expectCleanLog(conversation.app.capture, [
    ...conversation.said.filter((text) => text.length > 3),
    SPOKEN_SO_FAR,
    conversation.relayToken,
    DIGIT_CALL_SID,
    LOCAL_VALUES.accountSid,
    LOCAL_VALUES.signingSecret,
  ]);
}

export interface DialOptions {
  /** The caller turns the reading of the bill off once it was read out at the start (`startSolo`). */
  readonly readsNothing?: boolean;
}

/**
 * Dials the test app running the full conversation, connects the relay socket and hears the
 * welcome. The call gets its own fake facades, unpaired.
 */
export async function dialIn({ readsNothing = false }: DialOptions = {}): Promise<Conversation> {
  const fakes: { readonly fake: FakeFacades; readonly handle: CallHandle }[] = [];
  const reading = readsNothing ? callsThatRead() : null;
  const app = await createScriptedVoiceApp({
    env: localVoiceEnv('full'),
    facades: (handle, scheduler) => {
      const fake = createFakeFacades({ clock: scheduler, call: handle, start: 'unpaired' });
      fakes.push({ fake, handle });
      return fake;
    },
    ...(reading === null ? {} : { flow: reading.flow }),
  });
  apps.add(app);
  watchLog(app.capture);
  const model = scriptModel(app.intents);

  const caller = callerFor(app.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
  const answer = await caller.dial();
  const relayToken = answer.twiml?.relayToken;
  if (relayToken === undefined || relayToken === null) {
    throw new Error('The call was not answered with a relay token.');
  }
  const relay = await caller.connect();
  await flush(relay, app.scheduler);

  const [made] = fakes;
  const [tracker] = app.trackers();
  if (made === undefined || fakes.length !== 1) {
    throw new Error('The connected call did not get one set of fake facades.');
  }
  if (tracker === undefined) throw new Error('The connected call has no playback tracker.');
  const { fake, handle } = made;
  const conversation = conversationOver({
    app,
    relay,
    readNoMore: reading === null ? null : () => reading.reads(handle, 'nothing'),
    handle,
    fake,
    tracker,
    model,
    relayToken,
  });
  conversations.push(conversation);
  return conversation;
}

/** A call just connected, with what the test holds of it. */
export type ConnectedCall = Pick<
  Conversation,
  'app' | 'handle' | 'fake' | 'tracker' | 'model' | 'relayToken' | 'readNoMore'
> & { readonly relay: RelayCall };

/** The call as a conversation, with what it reads of its bill by itself told apart by its log. */
export function conversationOver({ relay, ...connected }: ConnectedCall): Conversation {
  const { app, handle } = connected;
  let lines: SaidApart = { said: [], read: [] };
  const apart = (): SaidApart => {
    const all = relay.utterances();
    if (all.length !== lines.said.length + lines.read.length) {
      lines = apartFromTheReading(app.capture.records(), handle, all);
    }
    return lines;
  };
  return {
    ...connected,
    call: { ...relay, utterances: () => apart().said },
    everyLine: () => relay.utterances(),
    read: () => apart().read,
    timing: app.config.timing,
    said: [],
    cutOff: new Set<string>(),
  };
}

/**
 * Long enough for everything a turn says to have been sent: the speech queue may hold a line for
 * its coalescing window, and an optional alert for the quiet window after the caller spoke.
 */
export function drainMs(timing: Timing): number {
  return 2 * (timing.alertQuietMs + timing.coalesceMs + timing.consentGuardMs);
}

/** Lets the server's time move on by `ms`, and waits until everything it sent has arrived. */
export async function wait(conversation: Conversation, ms: number): Promise<void> {
  await flush(conversation.call, conversation.app.scheduler, ms);
}

/** Lets everything the call has to say be said. */
export async function drain(conversation: Conversation): Promise<void> {
  await wait(conversation, drainMs(conversation.timing));
}

/** The conversations whose caller has said something since the basket was reached (`startSolo`). */
const haveSpoken = new WeakSet<Conversation>();

/** The words of an utterance: a final prompt, after any partial prompts given. */
async function sayWords(
  conversation: Conversation,
  text: string,
  options: { readonly partials?: readonly string[] } = {},
): Promise<void> {
  haveSpoken.add(conversation);
  conversation.said.push(text);
  conversation.call.say(text, options);
  await flush(conversation.call, conversation.app.scheduler);
}

/**
 * One complete caller utterance: a final prompt, after any partial prompts given. The first words of a
 * call, and the first on a new basket, come as on a phone: the platform reports that the caller began to
 * speak, and the words come `UTTERANCE_MS` later. On a new basket the call uses them only when it can
 * tell that they began on it, so the caller waits first until they come late enough. Any other words
 * come at once, so that a test can count the time from them.
 */
export async function say(
  conversation: Conversation,
  text: string,
  options: { readonly partials?: readonly string[] } = {},
): Promise<void> {
  if (!haveSpoken.has(conversation)) {
    await wait(conversation, waitToSpeakMs(text, UTTERANCE_MS));
    await reportSpeaking(conversation);
  }
  await sayWords(conversation, text, options);
}

/** The platform reports that the caller begins to speak and, `UTTERANCE_MS` later, that it is over. */
async function reportSpeaking(conversation: Conversation): Promise<void> {
  conversation.call.sendInfo({ name: 'clientSpeaking', value: 'on' });
  await wait(conversation, UTTERANCE_MS);
  conversation.call.sendInfo({ name: 'clientSpeaking', value: 'off' });
}

/**
 * One complete caller utterance, as the platform reports it on a quiet call: that the caller begins to
 * speak and, `UTTERANCE_MS` later, the final prompt. So the call can tell when the words began.
 */
export async function speakUp(conversation: Conversation, text: string): Promise<void> {
  await reportSpeaking(conversation);
  await sayWords(conversation, text);
}

/**
 * The caller starts to speak over the speech in flight, as the platform reports it: an interrupt.
 * Everything still playing is cut off, and never finishes playing.
 */
export function bargeIn(conversation: Conversation): void {
  for (const utterance of conversation.tracker.sent()) {
    if (conversation.tracker.answer(utterance.id) === 'not-finished') {
      conversation.cutOff.add(utterance.id);
    }
  }
  conversation.call.interrupt(SPOKEN_SO_FAR);
}

/**
 * One caller utterance over the speech in flight: an interrupt when the caller starts to speak
 * and, `UTTERANCE_MS` later, the final prompt.
 */
export async function sayOver(conversation: Conversation, text: string): Promise<void> {
  bargeIn(conversation);
  await wait(conversation, UTTERANCE_MS);
  await sayWords(conversation, text);
}

/** Keypresses, one `dtmf` message each. */
export async function press(conversation: Conversation, keys: string): Promise<void> {
  conversation.call.press(keys);
  await flush(conversation.call, conversation.app.scheduler);
}

/**
 * Every utterance the caller hears while the action runs and while the call drains after it, but for
 * what the call reads of its bill by itself.
 */
export async function spokenAfter(
  conversation: Conversation,
  action: () => void | Promise<void>,
): Promise<string[]> {
  const mark = conversation.call.utterances().length;
  await action();
  await drain(conversation);
  return conversation.call.utterances().slice(mark);
}

/**
 * Declares that everything sent so far finished playing, in the order it was sent: the caller
 * heard it out. What the caller spoke over stays cut off.
 */
export function finishSpeech(conversation: Conversation): void {
  for (const utterance of [...conversation.tracker.sent()]) {
    if (
      !conversation.cutOff.has(utterance.id) &&
      conversation.tracker.answer(utterance.id) === 'not-finished'
    ) {
      conversation.tracker.finish(utterance.id);
    }
  }
}

/**
 * Hears out what the call says as it has its bill: the start, and then the whole bill, which it reads
 * by itself, one line at a time. After the last line there is nothing more.
 */
export async function hearTheBill(conversation: Conversation): Promise<void> {
  for (let line = 0; line <= BILL_READ.length; line += 1) {
    await drain(conversation);
    finishSpeech(conversation);
    await wait(conversation, 0);
  }
  expect(conversation.read(), 'the bill, read by itself').toEqual(BILL_READ);
}

/**
 * Hears the welcome out, presses 1 for the solo demo, and hears the start of the demo out, with the
 * whole bill, which the call reads by itself. The fake session facade gives the call the sample
 * basket. A caller who wants nothing read turns the reading off then, and hears that.
 */
export async function startSolo(conversation: Conversation): Promise<void> {
  finishSpeech(conversation);
  await press(conversation, '1');
  await hearTheBill(conversation);
  expect(
    callsOf(conversation.fake, 'session.startSolo').map((call) => call.result.ok),
    'the solo demo started',
  ).toEqual([true]);
  const { readNoMore } = conversation;
  if (readNoMore !== null) {
    expect(await spokenAfter(conversation, readNoMore)).toEqual([READS_NOTHING]);
    finishSpeech(conversation);
    await wait(conversation, 0);
  }
  haveSpoken.delete(conversation);
}

/** Every `config` message the server sent on the call, in order. */
export function configs(call: RelayCall): unknown[] {
  return call
    .messages()
    .filter(
      (message) =>
        typeof message === 'object' &&
        message !== null &&
        (message as { type?: unknown }).type === 'config',
    );
}

/** The reasons of every confirmation that ended without consent, in order. */
export function endReasons(conversation: Conversation): unknown[] {
  return conversation.app.capture
    .records()
    .filter((record) => record.event === 'confirmationEnded')
    .map((record) => record.reason);
}

/* ------------------------------------------------------------------------------------------ *
 * Readbacks and the gate
 * ------------------------------------------------------------------------------------------ */

/** The ids of every utterance the consent gate sent, from the call's speech trace in the log. */
function gateSpeech(conversation: Conversation): Set<string> {
  const ids = new Set<string>();
  for (const record of conversation.app.capture.records()) {
    if (
      record.event === 'speechSent' &&
      record.gate === true &&
      typeof record.sentId === 'string'
    ) {
      ids.add(record.sentId);
    }
  }
  return ids;
}

/**
 * Every readback of an item the call sent, oldest first: speech of the consent gate that names the
 * item and ends with its question.
 */
export function readbacksOf(conversation: Conversation, item: string): SentUtterance[] {
  const gate = gateSpeech(conversation);
  const named = wholeWords(item);
  return conversation.tracker
    .sent()
    .filter(
      (utterance) =>
        gate.has(utterance.id) &&
        named.test(utterance.text) &&
        QUESTION_AT_THE_END.test(utterance.text),
    );
}

/** The latest readback of an item; fails the test when there is none. */
export function latestReadback(conversation: Conversation, item: string): SentUtterance {
  const readback = readbacksOf(conversation, item).at(-1);
  if (readback === undefined) {
    throw new Error(
      `No readback of ${item} was sent. The call said: ${JSON.stringify(conversation.call.utterances())}`,
    );
  }
  return readback;
}

/**
 * Declares that the caller heard the latest readback of an item to the end, with everything else
 * said and not cut off, and lets the guard window pass: a 1 pressed next is a fresh 1.
 */
export async function armReadback(
  conversation: Conversation,
  item: string,
): Promise<SentUtterance> {
  const readback = latestReadback(conversation, item);
  if (conversation.cutOff.has(readback.id)) {
    throw new Error('The latest readback was cut off: let it be read again first.');
  }
  finishSpeech(conversation);
  await wait(conversation, conversation.timing.consentGuardMs);
  return readback;
}

/**
 * Fails unless every draft the call made was read back: for each draft, a readback naming its item
 * was sent at or after the time the draft was made.
 */
export function expectEveryDraftReadBack(conversation: Conversation): void {
  const gate = gateSpeech(conversation);
  const readbacks = conversation.tracker
    .sent()
    .filter((utterance) => gate.has(utterance.id) && QUESTION_AT_THE_END.test(utterance.text));
  for (const made of draftsMade(conversation.fake)) {
    const madeAt = made.draft.expiresAt - DRAFT_EXPIRY_MS;
    const item = wholeWords(made.line.item.spokenName);
    expect(
      readbacks.some((utterance) => utterance.sentAt >= madeAt && item.test(utterance.text)),
      `the draft for ${made.line.item.spokenName} was read back`,
    ).toBe(true);
  }
}

/**
 * A solo call on the sample basket in which the caller asked to make the coffee one: one draft is
 * made and its readback has been sent, and has not yet played to the end.
 */
export async function coffeeReadback(): Promise<Conversation> {
  const conversation = await dialIn();
  await startSolo(conversation);
  conversation.model.answer(
    MAKE_COFFEE_ONE,
    aboutItem('coffee', (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 })),
  );
  await say(conversation, MAKE_COFFEE_ONE);
  expect(draftsMade(conversation.fake), 'one draft is made').toHaveLength(1);
  expectReadback(latestReadback(conversation, COFFEE).text, {
    item: COFFEE,
    counts: ['two', 'one'],
  });
  return conversation;
}

/* ------------------------------------------------------------------------------------------ *
 * The basket, drafts and requests
 * ------------------------------------------------------------------------------------------ */

type CallOf<M extends FakeFacadeCall['method']> = Extract<FakeFacadeCall, { readonly method: M }>;

/** Every call the dialog made through the fakes with this method, oldest first. */
export function callsOf<M extends FakeFacadeCall['method']>(
  fake: FakeFacades,
  method: M,
): CallOf<M>[] {
  return fake.calls.filter((call): call is CallOf<M> => call.method === method);
}

/** The line on the bill for an item; fails the test when there is none. */
export function lineOf(fake: FakeFacades, sku: Sku): LineFacts {
  const line = fake.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line;
}

/** The drafts made, oldest first. */
export function draftsMade(fake: FakeFacades): LineDraftFacts[] {
  return callsOf(fake, 'draft.create').flatMap((call) =>
    call.result.ok ? [call.result.value] : [],
  );
}

/** The id of the call's current draft; fails the test when there is none. */
export function currentDraftId(fake: FakeFacades): DraftFacts['draft']['draftId'] {
  const current = fake.draft.current();
  if (current === null) throw new Error('No draft is current.');
  return current.draft.draftId;
}

/** The reasons each time the draft was discarded while it was the current one. */
export function discardReasons(
  fake: FakeFacades,
  draftId: DraftFacts['draft']['draftId'],
): string[] {
  return callsOf(fake, 'draft.discard')
    .filter((call) => call.draftId === draftId && call.discarded)
    .map((call) => call.reason);
}

/** The cards sent: every submit the fake accepted. */
export function cardsSent(fake: FakeFacades): Request[] {
  return callsOf(fake, 'request.submit').flatMap((call) =>
    call.result.ok ? [call.result.value] : [],
  );
}

/** Fails if any card was sent or any request withdrawn. */
export function expectNoCard(conversation: Conversation, what = 'no card is sent'): void {
  expect(cardsSent(conversation.fake), what).toEqual([]);
  expect(conversation.fake.requests.sent(), what).toEqual([]);
  expect(
    callsOf(conversation.fake, 'request.withdraw').filter((call) => call.result.ok),
    'nothing is withdrawn',
  ).toEqual([]);
}

/** Fails unless exactly one card was sent, for this item, kind and proposed quantity. */
export function expectOneCard(
  conversation: Conversation,
  expected: {
    readonly sku: Sku;
    readonly kind: Request['kind'];
    readonly proposedQuantity: number | null;
  },
): LineRequest {
  expect(cardsSent(conversation.fake), 'exactly one card is sent').toHaveLength(1);
  const sent = conversation.fake.requests.sent();
  expect(sent, 'exactly one request exists').toHaveLength(1);
  const [request] = sent.map(lineChange);
  if (request === undefined) throw new Error('No request was sent.');
  expect({
    lineId: request.lineId,
    kind: request.kind,
    proposedQuantity: request.proposedQuantity,
  }).toEqual({
    lineId: lineOf(conversation.fake, expected.sku).lineId,
    kind: expected.kind,
    proposedQuantity: expected.proposedQuantity,
  });
  return request;
}

/** Fails unless exactly one card was sent: the coffee from two to one. */
export function expectCoffeeCard(conversation: Conversation): LineRequest {
  const request = expectOneCard(conversation, {
    sku: 'COF-I',
    kind: 'setQuantity',
    proposedQuantity: 1,
  });
  expect(request.expected.quantity, 'the card carries the quantity read back').toBe(2);
  return request;
}

/**
 * What the cashier and the register do when the cashier approves a quantity change and the
 * register commits it: the line is set, and the request closes as verified by its command, with
 * the line as the register now shows it.
 */
export function cashierApplies(
  conversation: Conversation,
  request: Request,
  sku: Sku,
  quantity: number,
): Request {
  const { fake } = conversation;
  fake.register.setQuantity(sku, quantity);
  const line = lineOf(fake, sku);
  const view = fake.query.view();
  if (!view.available) throw new Error('The basket is not available.');
  const now = conversation.app.scheduler.now();
  const verified = fake.requests.update(request.requestId, {
    status: 'VERIFIED',
    decision: 'approved',
    commandId: CommandIdSchema.parse('cashier-change'),
    origin: 'COMMAND',
    observed: {
      revision: view.revision,
      lineVersion: line.version,
      quantity: line.quantity,
      discountPaise: line.discountPaise,
    },
    timestamps: { ...request.timestamps, approvedAt: now, closedAt: now, updatedAt: now },
  });
  expect(RequestSchema.safeParse(verified).success, 'the verified request is valid').toBe(true);
  return verified;
}
