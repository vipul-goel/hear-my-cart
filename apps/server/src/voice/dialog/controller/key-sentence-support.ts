import type { Request } from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import type { Question } from '../../../services/facade.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import { withdrawalEndedText } from '../draft/spoken.js';
import { SPEECH_PAUSED } from '../pause/words.js';
import { REMOVAL } from '../resolve/relative.js';
import type { CallMode, Resolution } from '../types.js';
import { COFFEE, answerArrives, lineOf } from './key-lines-support.js';
import type { MenuCall } from './menu-repeat-support.js';
import { CONNECTED, SOLO_STARTED } from './words.js';

/*
 * Helpers for the tests of five kinds of line that end with a sentence that holds only in one
 * place of the call: the welcome with its choices, the solo start line and "Connected." with what
 * to ask, the pause message with its key, and the draft dialog's lines that end with how to get
 * the status of the request ("You can ask for its status." in answer to speech or said by the call
 * itself, "Press 6 for its status." in answer to a key or while speech is paused); and of the
 * receipt of a request in a solo demo, which has none. When keys or speech handled before such a
 * line is sent have moved the call out of the place that sentence was true for, the line is said
 * without it; every other sentence is said, in the same order, word for word.
 *
 * The words below are each line's sentences as the call says them today, split into the sentences
 * always said and the sentence of the place. The tests check them against the exported words
 * first, so that a line said whole is today's line byte for byte.
 *
 * Nothing here is used by production code. It imports no test harness: it works on any call that
 * has the members of `MenuCall`, as the conversation harness has.
 */

/* ------------------------------------------------------------------------------------------ *
 * The sentences of each line
 * ------------------------------------------------------------------------------------------ */

/** The welcome's first three sentences: the call's disclosure, said in every case. */
export const WELCOME_DISCLOSURE =
  'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. Please do not say personal or payment details on this call.';

/** The welcome's choices: its last two sentences, which offer the two words to say. */
export const WELCOME_CHOICES =
  'To try the demo, say demo. If you have a code from the cashier, say code.';

/** The sentences of the call's disclosure, in the order the welcome says them. */
export const DISCLOSURE_SENTENCES: readonly string[] = [
  'Welcome to Hear My Cart.',
  'I am an automated AI assistant, and this store is a simulation.',
  'Please do not say personal or payment details on this call.',
];

/** The solo start line's first sentence: the cashier is simulated. Said in every case. */
export const SOLO_DISCLOSURE = 'This is a solo demo, and the cashier is simulated.';

/** The solo start line's sentence of the linked call: what to ask. It names no key. */
export const SOLO_KEY_SENTENCE = 'Ask about your bill, for example, how many coffees.';

/** "Connected.", the connected line's sentence said in every case. */
export const CONNECTED_ALONE = 'Connected.';

/** The connected line's sentence of the linked call: what to ask. It names no key. */
export const CONNECTED_KEY_SENTENCE = 'Ask about your bill, for example, what is my total.';

/** The pause message's first four sentences: the pause notice, said in every case. */
export const PAUSE_NOTICE =
  'Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Alerts cannot be changed while speech is paused.';

/** The pause message's sentence that names a key. */
export const PAUSE_KEY_SENTENCE = 'Press star to resume.';

/** The receipt of a request in a solo demo, in every place. It names no key. */
export const SOLO_RECEIVED = 'The simulated cashier received your request and is checking it.';

/** The receipt sent once the request is no longer with the simulated cashier. */
export const SOLO_RECEIVED_ALONE = 'The simulated cashier received your request.';

/** The end of an offer to withdraw once the request's status changed: the sentences always said. */
export const STATUS_CHANGED_ENDED =
  'The status of your request changed, so it was not withdrawn. Nothing was sent.';

/** The end of an offer to withdraw cancelled once the request had closed: the sentences always said. */
export const CANCELLED_CLOSED = 'Nothing was sent. Your request was not withdrawn.';

/** The sentence of the draft dialog's lines that names 6: in answer to a key, and while paused. */
export const STATUS_KEY_SENTENCE = 'Press 6 for its status.';

/** The same sentence in words: in answer to speech, and in what the call says by itself. */
export const STATUS_WORDS_SENTENCE = 'You can ask for its status.';

/** The first line of the linked call, said without its sentence that names a key. */
export function firstLineAlone(mode: CallMode): string {
  return mode === 'solo' ? SOLO_DISCLOSURE : CONNECTED_ALONE;
}

/** The first line of the linked call, whole: the solo start line, or "Connected." and its key. */
export function firstLineWhole(mode: CallMode): string {
  return mode === 'solo' ? SOLO_STARTED : CONNECTED;
}

/**
 * Fails unless every line split above is today's line, word for word: the sentences always said,
 * then the sentence that names a key.
 */
export function expectTodaysWords(): void {
  expect(welcome(), 'the welcome').toBe(`${WELCOME_DISCLOSURE} ${WELCOME_CHOICES}`);
  expect(welcomeChoices(), "the welcome's choices").toBe(WELCOME_CHOICES);
  expect(DISCLOSURE_SENTENCES.join(' '), 'the disclosure').toBe(WELCOME_DISCLOSURE);
  expect(SOLO_STARTED, 'the solo start line').toBe(`${SOLO_DISCLOSURE} ${SOLO_KEY_SENTENCE}`);
  expect(CONNECTED, 'the connected line').toBe(`${CONNECTED_ALONE} ${CONNECTED_KEY_SENTENCE}`);
  expect(SPEECH_PAUSED, 'the pause message').toBe(`${PAUSE_NOTICE} ${PAUSE_KEY_SENTENCE}`);
  expect(withdrawalEndedText('targetChanged', true), 'the offer ended by a status change').toBe(
    `${STATUS_CHANGED_ENDED} ${STATUS_KEY_SENTENCE}`,
  );
  expect(withdrawalEndedText('cancelled', false), 'the offer cancelled once closed').toBe(
    `${CANCELLED_CLOSED} ${STATUS_KEY_SENTENCE}`,
  );
}

/**
 * Fails unless each sentence of the call's disclosure given is in the lines sent, whole and in
 * order: the welcome's three, the solo start line's first sentence, or both.
 */
export function expectDisclosed(said: readonly string[], sentences: readonly string[]): void {
  const text = said.join(' ');
  let from = 0;
  for (const sentence of sentences) {
    const at = text.indexOf(sentence, from);
    expect(at, `the disclosure sentence "${sentence}", in order`).toBeGreaterThanOrEqual(0);
    from = at + sentence.length;
  }
}

/* ------------------------------------------------------------------------------------------ *
 * Inputs and lines
 * ------------------------------------------------------------------------------------------ */

/** A call whose speech goes to a test resolver. */
export interface ResolvedCall {
  readonly h: MenuCall;
  readonly resolver: { next: Resolution };
}

/** Lets the call's timers run: every line sent for the inputs given since the last check. */
export async function heard(h: MenuCall): Promise<string[]> {
  await h.settle();
  return h.fresh();
}

/**
 * The caller says words that the resolver answers with `resolution`, and the answer is acted on.
 * No timer runs, so nothing queued for it has been sent.
 */
export async function says(
  c: ResolvedCall,
  resolution: Resolution,
  words = 'Can you help me with this?',
): Promise<void> {
  c.resolver.next = resolution;
  c.h.speak(words);
  await answerArrives();
}

/** "Remove the instant coffee.": a spoken change, as the resolver hands it back. */
export function coffeeRemoval(h: MenuCall): Resolution {
  return { kind: 'change', change: { lineId: lineOf(h, COFFEE).lineId, proposal: REMOVAL } };
}

/** "What is my total?": a question, as the resolver hands it back. */
const TOTAL: Question = Object.freeze({ field: 'total' });
export const TOTAL_QUESTION: Resolution = Object.freeze({ kind: 'query', question: TOTAL });

/** "What is the status of my request?", as the resolver hands it back. */
export const STATUS_QUESTION: Resolution = Object.freeze({ kind: 'status' });

/* ------------------------------------------------------------------------------------------ *
 * The request the call sent
 * ------------------------------------------------------------------------------------------ */

/** The request open now. */
export function openNow(h: MenuCall): Request {
  const open = h.fakes.request.open();
  if (open === null) throw new Error('expected the request open');
  return open;
}

/** The words of a request's status, from the bill as it is now. */
export function statusOf(h: MenuCall, request: Request | null): string {
  return requestStatusAnswer(request, h.fakes.query.view());
}

/**
 * The open request is received: on the cashier's screen, or in a solo demo by the simulated
 * cashier. Its outcome is queued; no timer runs, so it is not sent yet. The request as announced.
 */
export function receive(h: MenuCall): Request {
  return h.fakes.requests.update(openNow(h).requestId, { status: 'DELIVERED' });
}

/**
 * The cashier declines the open request, which then is no longer open. Its outcome is queued; no
 * timer runs, so it is not sent yet. The request as announced.
 */
export function decline(h: MenuCall): Request {
  return h.fakes.requests.update(openNow(h).requestId, {
    status: 'DECLINED',
    decision: 'declined',
  });
}
