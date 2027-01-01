import type { Request, Sku } from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import type { FakeLineSeed } from '../../../../../../tests/support/fake-facade/index.js';
import type { FakeIntentStep } from '../../../../src/ai/index.js';
import { lineChange } from '../../../../src/services/requests/test-support.js';
import {
  QUIET_MS,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
} from '../../../../src/voice/dialog/controller/test-support.js';
import { REPLAY_HOLD_LIMIT_MS, type Confirmation } from '../../../../src/voice/session/index.js';
import {
  TURN_MS,
  aboutItem,
  callsSince,
  lineOf,
  replyWith,
  scriptModel,
  type CallModel,
  type ModelReply,
} from './call-support.js';

/*
 * What the tests of the wait after a question back share: the words the caller hears, word for
 * word, the bills, the caller's words and the model's replies, the scenes the tests start from, and
 * the checks of what was sent.
 *
 * Every call is the controller's test call: a staffed call with the real call session and consent
 * gate, the real dialog modules with the real resolver, fake facades over an in-memory basket, a
 * scripted model and a fake clock. A readback counts as played to the end only when the test says
 * so, through the call's scripted playback tracker.
 */

/* ------------------------------------------------------------------------------------------ *
 * The words the caller hears
 * ------------------------------------------------------------------------------------------ */

/** What waits for an answer: a request read back, or the offer to withdraw the open request. */
export type Subject = 'draft' | 'offer';

/**
 * The line before the question is read again for an answer that did not count: a yes, or a 1 that
 * came while the call was not done with the caller's words.
 */
export const NOT_COUNTED: Readonly<Record<Subject, string>> = {
  draft: 'Nothing was sent yet. Let me ask again.',
  offer: 'Your request was not withdrawn yet. Let me ask again.',
};

/**
 * The state of the waiting confirmation when a line is said: armed (its reading played to the end
 * and the guard window passed); stopped (three interrupted readbacks, and none in flight); or
 * reading (any other state: a reading queued or playing, or a replay on its way).
 */
export type Stage = 'armed' | 'stopped' | 'reading';

const SORRY = "Sorry, I didn't catch that.";
const USE_THE_KEYPAD = 'You can use the keypad instead.';

/**
 * Fails unless what was heard is the recovery prompt, which names no key and no request, and then
 * the question, once: words that asked for nothing the call could take up are no answer to it.
 */
export function expectRecoveryThenReading(heard: readonly string[], reading: string): void {
  expect(heard, 'the line for the words, and the question again').toEqual([SORRY, reading]);
}

/** How a reading ends that has no keys: what to say to the question. */
const HOW_TO_ANSWER =
  /\? Please say yes to (?:send it, or no to cancel it|withdraw it, or no to keep it)\.$/;

/**
 * The question with its keys, as it is from the second failed answer in a row on: they stand in place
 * of the sentence on how to answer it.
 */
export function withKeys(reading: string): string {
  if (!HOW_TO_ANSWER.test(reading)) throw new Error(`No reading without keys: ${reading}`);
  return reading.replace(HOW_TO_ANSWER, '? Say yes or no, or press 1 for yes, 2 for no.');
}

/**
 * Fails unless what was heard is the line after two questions back, which names no key and no
 * request while a confirmation is pending, and then the question, once. That line stands for two
 * failed answers, so the question has its keys.
 */
export function expectKeypadThenReading(heard: readonly string[], reading: string): void {
  expect(heard, 'the line for the words, and the question again').toEqual([
    USE_THE_KEYPAD,
    withKeys(reading),
  ]);
}

/** The recovery prompt with no confirmation pending: at a first failure, and from the second on. */
export const RECOVERY_WITH_NOTHING_PENDING = `${SORRY} Please say it again.`;
export const RECOVERY_SECOND_IN_A_ROW = `${SORRY} Press the hash key for the keypad menu, or 0 for help.`;

/** The line after two questions back with no confirmation pending. */
export const KEYPAD_WITH_NOTHING_PENDING = `${USE_THE_KEYPAD} Press the hash key for the keypad menu, or 0 for help.`;

/** The question when a count is missing. */
export const HOW_MANY = 'How many should remain?';

/** The question that asks which coffee is meant: no document fixes the order of the two. */
export const WHICH_COFFEE: readonly string[] = [
  'Which coffee do you mean: instant coffee or filter coffee?',
  'Which coffee do you mean: filter coffee or instant coffee?',
];

/** The question about the one coffee on the bill. */
export const DO_YOU_MEAN_COFFEE = 'Do you mean instant coffee?';

/** The line when words, not keys, would start a change while a request is open. */
export const REQUEST_OPEN = 'A request is already open. You can ask for its status.';

/** The line when 2 cancels a request read back. */
export const REQUEST_CANCELLED = 'Request cancelled. Nothing was sent.';

/** The line when 2 keeps the open request the call offered to withdraw. */
export const REQUEST_KEPT = 'Your request was not withdrawn and is still open.';

/* ------------------------------------------------------------------------------------------ *
 * Bills, words and replies
 * ------------------------------------------------------------------------------------------ */

/** Both coffees on the bill. Bread comes first, so the keypad menu's first item is the bread. */
export const TWO_COFFEES: readonly FakeLineSeed[] = [
  { sku: 'BRD', quantity: 1 },
  { sku: 'COF-I', quantity: 2 },
  { sku: 'COF-F', quantity: 1 },
  { sku: 'RIC', quantity: 1 },
  { sku: 'TEA', quantity: 1 },
];

/** The same bill with instant coffee as its only coffee. */
export const ONE_COFFEE: readonly FakeLineSeed[] = TWO_COFFEES.filter(
  (seed) => seed.sku !== 'COF-F',
);

export const REMOVE_TEA = 'Remove the tea.';
export const MAKE_COFFEE_ONE = 'Make the coffee one.';
export const TAKE_SOME_OFF = 'Take some of the coffee off.';
export const REMOVE_COFFEE = 'Remove coffee.';
export const REMOVE_THE_COFFEE = 'Remove the coffee.';
export const COFFEE_PRICE = 'How much is the coffee?';
export const THE_COFFEE = 'The coffee.';
export const MAKE_IT_THREE = 'Actually, make it three.';
export const LEAVE_IT = 'Wait, leave it.';
export const TOTAL = 'What is the total?';

/** A removal of the item, as an honest model replies. */
export function removal(item: string): ModelReply {
  return aboutItem(item, (ref) => ({ kind: 'removeDraft', ref }));
}

/** A change of the item to this count, as an honest model replies. */
export function setTo(item: string, quantity: number): ModelReply {
  return aboutItem(item, (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: quantity }));
}

/** A change of instant coffee by one fewer. */
export const ONE_FEWER: ModelReply = aboutItem('instant coffee', (ref) => ({
  kind: 'relativeQuantityDraft',
  ref,
  delta: -1,
}));

/** A question about the price of the item. */
export function priceOf(item: string): ModelReply {
  return aboutItem(item, (ref) => ({ kind: 'query', field: 'linePrice', ref }));
}

/** The model asks for a clarification. */
export const CLARIFY: ModelReply = replyWith({ kind: 'clarify' });

/** A question about the total, answered at once or after `delayMs`. */
export function theTotal(delayMs?: number): ModelReply {
  return replyWith({ kind: 'query', field: 'total' }, delayMs === undefined ? {} : { delayMs });
}

/** The two ways the model fails. */
export const FAILURES = ['times out', 'is unavailable'] as const;
export type Failure = (typeof FAILURES)[number];

/**
 * The model fails: it answers a second after the model timeout, so the question times out; or it
 * is unavailable, at once or after `delayMs`.
 */
export function modelFails(h: ConversationHarness, how: Failure, delayMs?: number): ModelReply {
  const step: FakeIntentStep =
    how === 'times out'
      ? {
          kind: 'intent',
          intent: { kind: 'unsupported' },
          delayMs: h.config.timing.modelTimeoutMs + 1_000,
        }
      : delayMs === undefined
        ? { kind: 'failure', failure: 'unavailable' }
        : { kind: 'failure', failure: 'unavailable', delayMs };
  return () => step;
}

/* ------------------------------------------------------------------------------------------ *
 * The confirmation and its readings
 * ------------------------------------------------------------------------------------------ */

/** How many interrupted readbacks stop the replays (docs/TRD.md, section 9.4). */
const INTERRUPTIONS_THAT_STOP = 3;

/** How long the replay waits after an interrupt message, with nothing else said. */
export const HOLD_WAIT_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);

/** Longer than the quiet window, shorter than the model timeout. */
export const AFTER_REPLAY_MS = QUIET_MS + 500;

/** The pending confirmation; fails the test when there is none. */
export function pendingOf(h: ConversationHarness): Confirmation {
  const pending = h.callSession.gate.pending();
  if (pending === null) throw new Error('No confirmation is pending.');
  return pending;
}

/** The state of the pending confirmation, as the lines are worded by it. */
export function stageOf(pending: Confirmation): Stage {
  if (pending.state === 'armed') return 'armed';
  const stopped = pending.interruptions >= INTERRUPTIONS_THAT_STOP && pending.utteranceId === null;
  return stopped ? 'stopped' : 'reading';
}

/** The words of the reading in flight now; fails the test when none is. */
export function readingInFlight(h: ConversationHarness): string {
  const id = pendingOf(h).utteranceId;
  const sent = h.tracker.sent().find((utterance) => utterance.id === id);
  if (sent === undefined) throw new Error('No reading is in flight.');
  return sent.text;
}

/** Lets the reading in flight play to the end and the guard window pass. */
export async function arm(h: ConversationHarness): Promise<void> {
  await h.armReadback();
  expect(pendingOf(h).state, 'the reading was heard to the end').toBe('armed');
  h.fresh();
}

/**
 * The caller cuts into the reading three times with an interrupt message, each time once the
 * reading has been read again: the replays stop, and the call says so.
 */
export async function stopReplays(h: ConversationHarness): Promise<void> {
  for (let round = 0; round < INTERRUPTIONS_THAT_STOP; round += 1) {
    await h.settle();
    h.interrupt();
    await h.settle(HOLD_WAIT_MS);
  }
  expect(stageOf(pendingOf(h)), 'the replays have stopped').toBe('stopped');
  h.fresh();
}

/* ------------------------------------------------------------------------------------------ *
 * Scenes
 * ------------------------------------------------------------------------------------------ */

/** Speaks one utterance, lets `ms` pass, and returns what the caller heard meanwhile. */
export async function turn(
  h: ConversationHarness,
  words: string,
  ms: number = TURN_MS,
): Promise<string[]> {
  h.fresh();
  h.speak(words);
  await h.settle(ms);
  return h.fresh();
}

/** Presses keys, lets `ms` pass, and returns what the caller heard meanwhile. */
export async function pressed(
  h: ConversationHarness,
  keys: string,
  ms: number = TURN_MS,
): Promise<string[]> {
  h.fresh();
  h.press(keys);
  await h.settle(ms);
  return h.fresh();
}

/**
 * The caller asks for a change and its readback is sent; it has not played to the end. Returns the
 * words of the readback.
 */
export async function draftRead(
  h: ConversationHarness,
  model: CallModel,
  words: string,
  reply: ModelReply,
): Promise<string> {
  model.answer(words, reply);
  h.speak(words);
  await h.settle();
  const pending = pendingOf(h);
  expect(pending.subject.kind, 'the change is read back').toBe('draft');
  expect(pending.state, 'the readback is being read').toBe('reading');
  const text = readingInFlight(h);
  h.fresh();
  return text;
}

/** The removal of the tea, read back; the readback has not played to the end. */
export function teaRemovalRead(h: ConversationHarness, model: CallModel): Promise<string> {
  return draftRead(h, model, REMOVE_TEA, removal('tea'));
}

/** The removal of the tea, read back and heard to the end. Returns the words of the readback. */
export async function teaRemovalArmed(h: ConversationHarness, model: CallModel): Promise<string> {
  const text = await teaRemovalRead(h, model);
  await arm(h);
  return text;
}

/** Instant coffee from two to one, read back; the readback has not played to the end. */
export function coffeeDraftRead(h: ConversationHarness, model: CallModel): Promise<string> {
  return draftRead(h, model, MAKE_COFFEE_ONE, setTo('instant coffee', 1));
}

/** Instant coffee from two to one, read back and heard to the end. */
export async function coffeeDraftArmed(h: ConversationHarness, model: CallModel): Promise<string> {
  const text = await coffeeDraftRead(h, model);
  await arm(h);
  return text;
}

/**
 * The removal of the bread, sent through the keypad menu: the request is open and unapproved. The
 * bill must hold the bread as its first line. What was said until then is forgotten.
 */
export async function breadRequestOpen(h: ConversationHarness): Promise<Request> {
  await sendRemovalOfFirstItem(h);
  await h.settle(TURN_MS);
  const open = h.fakes.request.open();
  if (open === null) throw new Error('No request is open.');
  const { lineId } = lineChange(open);
  expect(lineId, 'the open request is about the bread').toBe(lineOf(h, 'BRD').lineId);
  expect(open.status, 'the open request is unapproved').toBe('QUEUED');
  h.fresh();
  return open;
}

/** The offer to withdraw the open request, and the words it is read in. */
export interface Offer {
  readonly request: Request;
  readonly text: string;
}

/** 6 gives the status of the bread request and the offer to withdraw it, still being read. */
export async function breadOfferRead(h: ConversationHarness): Promise<Offer> {
  const request = await breadRequestOpen(h);
  h.press('6');
  await h.settle();
  const pending = pendingOf(h);
  expect(pending.subject, 'the offer').toEqual({
    kind: 'withdrawal',
    requestId: request.requestId,
  });
  expect(pending.state, 'the offer is being read').toBe('reading');
  const text = readingInFlight(h);
  h.fresh();
  return { request, text };
}

/** The offer to withdraw the bread request, heard to the end. */
export async function breadOfferArmed(h: ConversationHarness): Promise<Offer> {
  const offer = await breadOfferRead(h);
  await arm(h);
  return offer;
}

/** The ways a scene reaches the state the line is said in. */
export type Approach = 'armed' | 'stopped' | 'replay on its way' | 'readback playing';

/** Which of the two lines a scene ends with. The question is read again after either. */
export type Line = 'recovery prompt' | 'keypad line';

/** A call that has just heard one of the two lines while a confirmation is pending. */
export interface LineScene {
  readonly h: ConversationHarness;
  readonly model: CallModel;
  readonly subject: Subject;
  /** The words of the request's reading: the readback, or the withdraw offer. */
  readonly reading: string;
  /** The open request the offer is about; null for a request read back. */
  readonly request: Request | null;
  /** What the caller heard for the words that got the line, with a reading that came with it. */
  readonly heard: readonly string[];
}

/**
 * A staffed call on the bill with both coffees: the removal of the tea read back, or the offer to
 * withdraw the bread request. The confirmation is brought to the state of the approach, then the
 * caller's words get the line: for the recovery prompt, words the model fails on at once; for the
 * keypad line, "How much is the coffee?", which gets "Which coffee do you mean ...?", and then
 * "The coffee.". With the readback playing, the model answers the last words only once the reading
 * has been read again, so the line is said while that reading plays.
 */
export async function lineScene(
  line: Line,
  subject: Subject,
  approach: Approach,
): Promise<LineScene> {
  const h = await staffedCall({ lines: TWO_COFFEES });
  const model = scriptModel(h);
  let reading: string;
  let request: Request | null = null;
  if (subject === 'draft') {
    reading = await teaRemovalRead(h, model);
  } else {
    const offer = await breadOfferRead(h);
    reading = offer.text;
    request = offer.request;
  }
  if (approach === 'armed') await arm(h);
  if (approach === 'stopped') await stopReplays(h);

  // In the reading state only the line itself is waited for, so that a reading the gate says
  // later by itself is not counted with it.
  const settled = approach === 'armed' || approach === 'stopped';
  const lastDelay = approach === 'readback playing' ? AFTER_REPLAY_MS : undefined;
  const lastWait = settled ? TURN_MS : (lastDelay ?? 0);
  let heard: string[];
  if (line === 'recovery prompt') {
    const words = subject === 'draft' ? MAKE_IT_THREE : LEAVE_IT;
    model.answer(words, modelFails(h, 'is unavailable', lastDelay));
    heard = await turn(h, words, lastWait);
  } else {
    model.answer(COFFEE_PRICE, priceOf('instant coffee'));
    model.answer(
      THE_COFFEE,
      lastDelay === undefined ? CLARIFY : replyWith({ kind: 'clarify' }, { delayMs: lastDelay }),
    );
    const asked = await turn(h, COFFEE_PRICE, settled ? TURN_MS : 0);
    expect(asked, 'what the caller hears for the question about the price').toHaveLength(1);
    expect(WHICH_COFFEE, 'the question back').toContain(asked[0]);
    heard = await turn(h, THE_COFFEE, lastWait);
  }
  expect(stageOf(pendingOf(h)), 'the state of the confirmation after the line').toBe('reading');
  return { h, model, subject, reading, request, heard };
}

/* ------------------------------------------------------------------------------------------ *
 * What was sent
 * ------------------------------------------------------------------------------------------ */

/** A request as the cashier would get it. */
export interface SentRequest {
  readonly sku: Sku;
  readonly kind: Request['kind'];
  readonly proposedQuantity: number | null;
}

export const TEA_REMOVAL: SentRequest = { sku: 'TEA', kind: 'remove', proposedQuantity: 0 };
export const RICE_REMOVAL: SentRequest = { sku: 'RIC', kind: 'remove', proposedQuantity: 0 };
export const COFFEE_REMOVAL: SentRequest = { sku: 'COF-I', kind: 'remove', proposedQuantity: 0 };
export const FILTER_COFFEE_REMOVAL: SentRequest = {
  sku: 'COF-F',
  kind: 'remove',
  proposedQuantity: 0,
};
export const COFFEE_TO_ONE: SentRequest = {
  sku: 'COF-I',
  kind: 'setQuantity',
  proposedQuantity: 1,
};
export const COFFEE_TO_THREE: SentRequest = {
  sku: 'COF-I',
  kind: 'setQuantity',
  proposedQuantity: 3,
};

/** The sends since `mark`. */
export function sendsSince(h: ConversationHarness, mark: number): string[] {
  return callsSince(h, mark).filter((method) => method === 'request.submit');
}

/** The withdrawals since `mark`. */
export function withdrawalsSince(h: ConversationHarness, mark: number): string[] {
  return callsSince(h, mark).filter((method) => method === 'request.withdraw');
}

/** Fails unless one request was sent since `mark`, it is the only request, and it is this one. */
export function expectSentOnce(h: ConversationHarness, mark: number, expected: SentRequest): void {
  expect(sendsSince(h, mark), 'requests sent').toEqual(['request.submit']);
  const sent = h.fakes.requests.sent();
  expect(sent, 'requests the call has sent').toHaveLength(1);
  const [request] = sent.map(lineChange);
  expect(
    {
      lineId: request?.lineId,
      kind: request?.kind,
      proposedQuantity: request?.proposedQuantity,
    },
    'the request sent',
  ).toEqual({
    lineId: lineOf(h, expected.sku).lineId,
    kind: expected.kind,
    proposedQuantity: expected.proposedQuantity,
  });
}

/** Fails unless nothing was sent since `mark`, and the call has sent no request at all. */
export function expectNothingSent(h: ConversationHarness, mark: number, what: string): void {
  expect(sendsSince(h, mark), what).toEqual([]);
  expect(h.fakes.requests.sent(), 'requests the call has sent').toEqual([]);
}

/** Fails unless the open request was withdrawn once since `mark`. */
export function expectWithdrawnOnce(h: ConversationHarness, mark: number, request: Request): void {
  expect(withdrawalsSince(h, mark), 'withdrawals').toEqual(['request.withdraw']);
  expect(h.fakes.request.open(), 'the open request').toBeNull();
  const latest = h.fakes.request.latest();
  expect({ requestId: latest?.requestId, status: latest?.status }, 'the request withdrawn').toEqual(
    { requestId: request.requestId, status: 'WITHDRAWN' },
  );
}

/** Fails unless nothing was withdrawn since `mark`, and the request is still open. */
export function expectNothingWithdrawn(
  h: ConversationHarness,
  mark: number,
  request: Request,
  what: string,
): void {
  expect(withdrawalsSince(h, mark), what).toEqual([]);
  expect(h.fakes.request.open()?.requestId, 'the request is still open').toBe(request.requestId);
}

/**
 * The first 1 does nothing, and the caller hears exactly that nothing was done yet and then the
 * request itself, once, as a new reading. Another 1 before the end of that reading does nothing
 * either, and neither of them counts once it was heard.
 */
async function firstOneBringsReading(
  h: ConversationHarness,
  subject: Subject,
  reading: string,
  expectNothing: (what: string) => void,
): Promise<void> {
  const before = pendingOf(h);
  const { id, utteranceId } = before;
  const told = await pressed(h, '1');
  expectNothing('what the first 1 does');
  expect(told, 'what the caller hears for the first 1').toEqual([NOT_COUNTED[subject], reading]);
  const now = pendingOf(h);
  expect(now.id, 'the same request waits').toBe(id);
  expect(now.state, 'it is being read again').toBe('reading');
  expect(now.utteranceId, 'a new reading').not.toBe(utteranceId);
  await pressed(h, '1', 0);
  expectNothing('what a 1 over the new reading does');
  await arm(h);
  expectNothing('what either 1 does later');
}

/**
 * The first 1 sends nothing and brings the request again, in the words of its `reading`. The first
 * fresh 1 after that reading sends `expected` once.
 */
export async function expectHeldThenSent(
  h: ConversationHarness,
  reading: string,
  expected: SentRequest,
): Promise<void> {
  const mark = h.fakes.calls.length;
  await firstOneBringsReading(h, 'draft', reading, (what) => {
    expectNothingSent(h, mark, what);
  });
  await pressed(h, '1');
  expectSentOnce(h, mark, expected);
}

/**
 * The first 1 withdraws nothing and brings the offer again. The first fresh 1 after that reading
 * withdraws the request once.
 */
export async function expectHeldThenWithdrawn(
  h: ConversationHarness,
  { request, text }: Offer,
): Promise<void> {
  const mark = h.fakes.calls.length;
  await firstOneBringsReading(h, 'offer', text, (what) => {
    expectNothingWithdrawn(h, mark, request, what);
  });
  await pressed(h, '1');
  expectWithdrawnOnce(h, mark, request);
}
