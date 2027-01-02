import type { Request, Sku } from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import type { BasketView, DraftFacts, LineFacts } from '../../../services/facade.js';
import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type Confirmation,
} from '../../session/index.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import {
  ANSWER_KEYS_ALONE,
  ANSWER_TO_SEND,
  ANSWER_TO_WITHDRAW,
  draftReadback,
  withdrawOffer,
} from '../../templates/readback/index.js';
import { readbackStoppedTryAgain, sessionPrompts } from '../../templates/session-prompts.js';
import type { DtmfKey } from '../../twilio/types.js';
import { actionLine, itemLine, quantityPrompt } from '../guided/index.js';
import type { Resolution, Resolver } from '../types.js';

/*
 * Helpers for the tests of the lines that name keys. Every step gives the call one input (one key,
 * one utterance or one interruption) and then lets the call's timers run, so that every line said
 * for it has been sent before the next input arrives. Each step returns what was sent for its
 * input, or checks it and fails at once when the call said anything else, so a call is always
 * brought to a state by the same lines the tests of that state pin.
 *
 * The calls are those of the conversation tests: the sample basket, whose first item is instant
 * coffee (two packets), then rice, bread and tea (one each). The keypad menu drafts the removal of
 * instant coffee; that draft is sent with a fresh 1 once its readback was heard to the end; 6 then
 * offers to withdraw it.
 *
 * Nothing here is used by production code. It imports no test harness: it works on any call that
 * has the members of `KeyLinesCall`, as the conversation harness has.
 */

/** What these helpers use of a call under test. */
export interface KeyLinesCall {
  press(keys: string): void;
  speak(text: string, final?: boolean): void;
  interrupt(): void;
  settle(ms?: number): Promise<void>;
  fresh(): string[];
  armReadback(): Promise<void>;
  /** Declares the line sent most recently heard to the end. */
  readonly tracker: { finish(): void };
  readonly config: {
    readonly timing: { readonly alertQuietMs: number; readonly coalesceMs: number };
  };
  readonly callSession: {
    readonly gate: { pending(): Confirmation | null };
    paused(): boolean;
  };
  readonly fakes: {
    readonly register: { line(sku: Sku): LineFacts | null };
    readonly query: { view(): BasketView };
    readonly draft: { current(): DraftFacts | null };
    readonly request: { open(): Request | null; latest(): Request | null };
  };
}

/* ------------------------------------------------------------------------------------------ *
 * The sample basket
 * ------------------------------------------------------------------------------------------ */

export const COFFEE: Sku = 'COF-I';
export const RICE: Sku = 'RIC';
export const BREAD: Sku = 'BRD';
export const TEA: Sku = 'TEA';

/**
 * Help asked for in speech with nothing waiting, on the sample basket: in a staffed call and in a
 * solo demo with no request open, and in either while one is open.
 */
export const HELP_ON_THE_BILL = {
  staffed:
    'You can ask about any item, for example, how much is the rice, or say, read the whole bill. You can also ask the cashier for a change, for example, remove the bread. You can also ask the cashier to add an item, or for help. To hear the keys, say, which keys.',
  solo: "You can ask about any item, for example, how much is the rice, or say, read the whole bill. You can also ask the cashier for a change, for example, remove the bread. When you are done, say, I'm finished. To hear the keys, say, which keys.",
  requestOpen:
    'You can ask about any item, for example, how much is the rice, or say, read the whole bill. You can also ask how your request stands. To hear the keys, say, which keys.',
} as const;

/** The same in a staffed call that reads every item of its bill aloud, as every real call begins. */
export const HELP_WHILE_READING =
  'You can ask about any item, for example, how much is the rice, or say, read the whole bill. You can also ask the cashier for a change, for example, remove the bread. To hear less, say, only totals, or, stop reading. To hear the keys, say, which keys.';

/**
 * The first refusal in a row of a request the call does not support, with nothing waiting, on the
 * sample basket: with no request open, and while one is.
 */
export const CANNOT_HELP_FIRST =
  "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.";
export const CANNOT_HELP_REQUEST_OPEN =
  "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and how your request stands. Say help for examples.";

/** The item's line on the bill now. */
export function lineOf(h: KeyLinesCall, sku: Sku): LineFacts {
  const line = h.fakes.register.line(sku);
  if (line === null) throw new Error('expected the item on the bill');
  return line;
}

/** The menu's line for an item on the bill now, with the lead the menu says before it. */
export function itemLineOf(
  h: KeyLinesCall,
  lead: Parameters<typeof itemLine>[0],
  sku: Sku,
): string {
  const line = lineOf(h, sku);
  return itemLine(lead, line.item, line.quantity);
}

/* ------------------------------------------------------------------------------------------ *
 * Time
 * ------------------------------------------------------------------------------------------ */

/** The quiet window after caller speech: the gate reads an interrupted readback again after it. */
export function quietMs(h: KeyLinesCall): number {
  return h.config.timing.alertQuietMs;
}

/** How long the gate waits after an interruption before it reads an interrupted readback again. */
export function holdWaitMs(h: KeyLinesCall): number {
  return Math.max(REPLAY_HOLD_LIMIT_MS, quietMs(h));
}

/** How long a line with a coalescing key waits before it is sent. */
export function coalesceMs(h: KeyLinesCall): number {
  return h.config.timing.coalesceMs;
}

/** Long enough for everything the call says by itself after a line to have been sent. */
export const AFTER_MS = 5_000;

/* ------------------------------------------------------------------------------------------ *
 * One input at a time
 * ------------------------------------------------------------------------------------------ */

/** Fails when lines were sent that no step has read: a step starts from a quiet call. */
function nothingUnread(h: KeyLinesCall): void {
  expect(h.fresh(), 'lines sent before this input that no step read').toEqual([]);
}

/** One key, then the call's timers: every line sent for it. */
export async function pressKey(h: KeyLinesCall, key: DtmfKey): Promise<string[]> {
  nothingUnread(h);
  h.press(key);
  await h.settle();
  return h.fresh();
}

/**
 * Several keys, one after another with nothing run between them (a quantity and the hash key, for
 * example), then the call's timers: every line sent for them.
 */
export async function pressKeys(h: KeyLinesCall, keys: string): Promise<string[]> {
  nothingUnread(h);
  h.press(keys);
  await h.settle();
  return h.fresh();
}

/** One final utterance, then the call's timers: every line sent for it. */
export async function sayWords(h: KeyLinesCall, words: string): Promise<string[]> {
  nothingUnread(h);
  h.speak(words);
  await h.settle();
  return h.fresh();
}

/**
 * The caller cuts into the speech, then the call's timers run until the gate's wait after an
 * interruption has ended: every line sent for it, the reading again or the stopped line included.
 */
export async function cutIn(h: KeyLinesCall): Promise<string[]> {
  nothingUnread(h);
  h.interrupt();
  await h.settle();
  const atOnce = h.fresh();
  await h.settle(holdWaitMs(h));
  return [...atOnce, ...h.fresh()];
}

/**
 * Lets the answer to an utterance arrive: promise callbacks run, and nothing else. The call's timers
 * do not run, so no line queued so far is sent, and the next input still comes before them.
 */
export async function answerArrives(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

/** Lines sent from now until `ms` from now, with no input. */
export async function saidWithin(h: KeyLinesCall, ms: number): Promise<string[]> {
  await h.settle(ms);
  return h.fresh();
}

/* ------------------------------------------------------------------------------------------ *
 * The consent gate
 * ------------------------------------------------------------------------------------------ */

/** The confirmation the gate holds now. */
export function pendingOf(h: KeyLinesCall): Confirmation {
  const pending = h.callSession.gate.pending();
  if (pending === null) throw new Error('expected a confirmation pending');
  return pending;
}

/** The state of a confirmation that waits: heard to its end, its replays stopped, or being read. */
export type WaitingStage = 'armed' | 'stopped' | 'reading';

/** The state of the pending confirmation, from the gate's snapshot. */
export function stageOf(h: KeyLinesCall): WaitingStage {
  const pending = pendingOf(h);
  if (pending.state === 'armed') return 'armed';
  const stopped =
    pending.interruptions >= MAX_INTERRUPTED_READBACKS && pending.utteranceId === null;
  return stopped ? 'stopped' : 'reading';
}

/**
 * What follows the question of a confirmation that is read now for the first time: how to answer it in
 * words (`inWords`), or the keys alone while speech is paused, when nothing said can be an answer.
 */
export function endingNow<InWords extends string>(
  h: Pick<KeyLinesCall, 'callSession'>,
  inWords: InWords,
): InWords | typeof ANSWER_KEYS_ALONE {
  return h.callSession.paused() ? ANSWER_KEYS_ALONE : inWords;
}

/* ------------------------------------------------------------------------------------------ *
 * Bringing a call to a context, one input at a time
 * ------------------------------------------------------------------------------------------ */

/** The hash key opens the keypad menu at instant coffee. */
export async function openMenu(h: KeyLinesCall): Promise<void> {
  const expected = [itemLineOf(h, 'opened', COFFEE)];
  expect(await pressKey(h, '#'), 'the keypad menu opens').toEqual(expected);
}

/** The keypad menu, then 1: the action menu for instant coffee. */
export async function chooseCoffee(h: KeyLinesCall): Promise<void> {
  await openMenu(h);
  const expected = [actionLine(lineOf(h, COFFEE).item)];
  expect(await pressKey(h, '1'), 'instant coffee is chosen').toEqual(expected);
}

/** The action menu, then 1: the quantity entry for instant coffee. */
export async function askQuantity(h: KeyLinesCall): Promise<void> {
  await chooseCoffee(h);
  const expected = [quantityPrompt(lineOf(h, COFFEE).item)];
  expect(await pressKey(h, '1'), 'the quantity entry opens').toEqual(expected);
}

/** The action menu, then 2: the removal of instant coffee is drafted and read back. */
export async function draftRemoval(h: KeyLinesCall): Promise<DraftFacts> {
  await chooseCoffee(h);
  const said = await pressKey(h, '2');
  const facts = h.fakes.draft.current();
  if (facts === null) throw new Error('expected a draft');
  expect(said, 'the readback of the removal').toEqual([
    draftReadback(facts, endingNow(h, ANSWER_TO_SEND)),
  ]);
  expect(pendingOf(h).subject.kind, 'a draft waits for its key').toBe('draft');
  expect(stageOf(h), 'the readback is being read').toBe('reading');
  return facts;
}

/** The reading in flight is heard to the end and the guard window passes: nothing is said. */
export async function hearToTheEnd(h: KeyLinesCall): Promise<void> {
  nothingUnread(h);
  await h.armReadback();
  expect(h.fresh(), 'what is said while the reading is heard to the end').toEqual([]);
  expect(stageOf(h), 'heard to the end').toBe('armed');
}

/**
 * The caller cuts into the reading until the gate stops reading it again: it is read again after
 * each cut but the last, after which the stopped line is said.
 */
export async function stopReplays(h: KeyLinesCall, reading: () => string): Promise<void> {
  for (let cut = 1; cut <= MAX_INTERRUPTED_READBACKS; cut += 1) {
    const expected = cut < MAX_INTERRUPTED_READBACKS ? [reading()] : [stoppedLine(h)];
    expect(await cutIn(h), `what is said for interruption ${String(cut)}`).toEqual(expected);
  }
  expect(stageOf(h), 'the replays stopped').toBe('stopped');
}

/**
 * The line the gate says once it has stopped reading an interrupted reading again, as the
 * conversation words it for what waits on this call now: a request, a request while the bill
 * cannot be checked, or an offer to withdraw; with what to say and the keys while speech is on,
 * and with the keys alone while it is paused.
 */
export function stoppedLine(h: Pick<KeyLinesCall, 'callSession' | 'fakes'>): string {
  const offer = h.callSession.gate.pending()?.subject.kind === 'withdrawal';
  const checkable = h.fakes.query.view().available;
  if (h.callSession.paused()) {
    if (offer) return `${NOT_WITHDRAWN_AFTER_THREE} ${OFFER_KEYS_ALONE}`;
    return checkable ? sessionPrompts.readbackStopped('draft') : readbackStoppedTryAgain();
  }
  if (offer) return STOPPED_OFFER;
  return checkable ? STOPPED_REQUEST : STOPPED_REQUEST_UNCHECKED;
}

const NOTHING_SENT_AFTER_THREE = 'The message was interrupted three times, so nothing was sent.';
const NOT_WITHDRAWN_AFTER_THREE =
  'The message was interrupted three times, so your request was not withdrawn.';
const OFFER_KEYS_ALONE =
  'Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.';

/**
 * The line that stops the replays, word for word, as the full conversation says it while speech is
 * on: for a request, for a request while the bill cannot be checked, and for an offer to withdraw.
 * Each names what to say before the key.
 */
export const STOPPED_REQUEST = `${NOTHING_SENT_AFTER_THREE} Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu.`;
export const STOPPED_REQUEST_UNCHECKED = `${NOTHING_SENT_AFTER_THREE} Say repeat or press 7 to try again, say no or press 2 to cancel it, or press the hash key for the keypad menu.`;
export const STOPPED_OFFER = `${NOT_WITHDRAWN_AFTER_THREE} Say repeat or press 7 to hear the offer again, say no or press 2 to keep your request, or press the hash key for the keypad menu.`;

/**
 * The line the gate says when a key comes while it cannot tell whether the reading in flight
 * finished, before it reads it again, for a request or for an offer to withdraw.
 */
export function repromptLine(subject: 'draft' | 'withdrawal' = 'draft'): string {
  return sessionPrompts.consentUncertain(subject);
}

/** What the call says once the question of an armed confirmation has been followed by silence. */
export function yesOrNoLine(): string {
  return sessionPrompts.yesOrNo();
}

/** The feed-loss notice, which a staffed call says by itself as the source of the bill turns stale. */
export function feedLossLine(): string {
  return sessionPrompts.feedLoss();
}

/**
 * The removal of instant coffee is drafted, heard to the end and sent with 1: the call says the
 * request's status, which is heard to the end, so that no later interruption keeps it for a
 * replay. No confirmation is pending afterwards.
 */
export async function sendRemoval(h: KeyLinesCall): Promise<Request> {
  await draftRemoval(h);
  await hearToTheEnd(h);
  const said = await pressKey(h, '1');
  const sent = h.fakes.request.open();
  if (sent === null) throw new Error('expected the request open');
  expect(said, 'the status of the request sent').toEqual([
    requestStatusAnswer(sent, h.fakes.query.view()),
  ]);
  h.tracker.finish();
  expect(h.callSession.gate.pending(), 'nothing waits for a key').toBeNull();
  return sent;
}

/**
 * The status of the latest request as 6, and the status asked for in speech, say it: whole, as no
 * status names a key.
 */
export function statusForSix(h: KeyLinesCall): string {
  return requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view());
}

/**
 * With the removal of instant coffee open and unapproved, 6: the request's status, then the offer
 * to withdraw it, which is being read.
 */
export async function offerWithdrawal(h: KeyLinesCall): Promise<void> {
  const status = statusForSix(h);
  const item = lineOf(h, COFFEE).item;
  const said = await pressKey(h, '6');
  expect(said, 'the status, then the offer').toEqual([
    status,
    withdrawOffer(item, endingNow(h, ANSWER_TO_WITHDRAW)),
  ]);
  expect(pendingOf(h).subject.kind, 'the offer waits for its key').toBe('withdrawal');
  expect(stageOf(h), 'the offer is being read').toBe('reading');
}

/* ------------------------------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------------------------------ */

/**
 * Help asked for in speech while a confirmation waits, word for word: how it can be answered, for
 * a request and for an offer, in every state. It names no key; the question is read again after it.
 */
export const WAITING_HELP =
  'You can say yes or no, or ask about your bill. To hear the keys, say, which keys.';

/* ------------------------------------------------------------------------------------------ *
 * A resolver the test drives
 * ------------------------------------------------------------------------------------------ */

/**
 * Words that ask for help, and words that ask for the last answer again, in a form that is on no
 * closed list of the call: they reach the resolver in every state, which reads them as the test says.
 * The words on the lists, such as "Which keys?", "Help." and "Say that again.", never reach it once
 * the call has its basket: the call settles them itself, with a confirmation pending or not
 * (help-by-state.test.ts, spoken-answer.test.ts).
 */
export const HELP_IN_OTHER_WORDS = 'What are my options here?';
export const REPEAT_IN_OTHER_WORDS = 'Could I hear the last part a second time?';

const ABANDONED: Resolution = Object.freeze({ kind: 'abandoned' });

/** A resolver that answers every utterance as the test says, with no model. */
export interface WordsResolver extends Resolver {
  /** The resolution the next utterance gets. */
  next: Resolution;
  /** While true, a question back is marked as one that belongs to a change. */
  marksQuestions: boolean;
}

export function wordsResolver(): WordsResolver {
  const resolver: WordsResolver = {
    next: ABANDONED,
    marksQuestions: false,
    resolve(input) {
      const answer = resolver.next;
      return Promise.resolve(input.signal.aborted ? ABANDONED : answer);
    },
    reset: () => undefined,
    asksAboutChange: (resolution) => resolver.marksQuestions && resolution.kind === 'clarify',
    forgetQuestion: () => undefined,
  };
  return resolver;
}
