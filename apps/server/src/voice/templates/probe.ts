import type { IntentFailure, IntentKind } from '@hear-my-cart/contracts';
import type { Paise } from '@hear-my-cart/domain/money';

import { amountInWords } from './amount.js';

const UNDERSTOOD_PHRASES: Readonly<Record<IntentKind, string>> = {
  query: 'a question about the bill',
  watch: 'a request to follow an item',
  alerts: 'a change to alerts',
  reading: 'a change to how much of the bill is read aloud',
  quantityDraft: 'a request to change a quantity',
  relativeQuantityDraft: 'a request to change a quantity',
  removeDraft: 'a request to remove an item',
  reviewDraft: 'a request for a price or discount review',
  addDraft: 'a request to add an item',
  topicDraft: "a request for the cashier's help",
  help: 'a request for help',
  repeat: 'a request to repeat',
  stopWatch: 'a request to stop following an item',
  finish: 'something this service does not do',
  clarify: 'something I would need to ask you more about',
  nonsense: 'something I could not make sense of',
  unsupported: 'something this service does not do',
  questions: 'questions about the bill',
  several: 'several things at once',
};

const NOT_UNDERSTOOD_SENTENCES: Readonly<Record<IntentFailure, string>> = {
  timeout: 'The language service took too long to answer.',
  invalid: 'The language service gave an answer I could not use.',
  refused: 'The language service declined to answer.',
  unavailable: 'The language service is not available right now.',
};

export const PROBE_CONSENT_RESULTS = [
  'fresh',
  'early',
  'interrupted',
  'uncertain',
  'cancelled',
  'expired',
] as const;
export type ProbeConsentResult = (typeof PROBE_CONSENT_RESULTS)[number];

const CONSENT_RESULT_LINES: Readonly<Record<ProbeConsentResult, string>> = {
  fresh:
    'Your key arrived after the message finished. That is what a valid confirmation looks like. Nothing was sent.',
  early: 'Your key came too soon, so it did not count. Nothing was sent.',
  interrupted: 'The message was interrupted, so the key did not count. Nothing was sent.',
  uncertain:
    'I could not confirm that the message finished playing, so the key did not count. Nothing was sent.',
  cancelled: 'The keypad test was cancelled. Nothing was sent.',
  expired: 'The keypad test timed out. Nothing was sent.',
};

/** The first line of the test call. */
export function probeGreeting(): string {
  return (
    'This is the Hear My Cart test line. I am an automated AI assistant, and the store is a simulation. ' +
    'Please do not say personal or payment details. ' +
    'After this message, ask one short question about a grocery bill. For example: what is the total?'
  );
}

/** What the language service made of the caller's question. Nothing is acted on. */
export function probeUnderstood(kind: IntentKind): string {
  return `I understood that as ${UNDERSTOOD_PHRASES[kind]}. Nothing was changed.`;
}

/** Why no answer could be used. Nothing is acted on. */
export function probeNotUnderstood(failure: IntentFailure): string {
  return `${NOT_UNDERSTOOD_SENTENCES[failure]} Nothing was changed.`;
}

/** Said when a sound of the caller has ended the question and no words have followed. */
export function probeAskAgain(): string {
  return 'I did not catch that. Please ask your question again.';
}

/** The total of the sample bill. */
export function probeSampleTotal(total: Paise): string {
  return `The sample bill total is ${amountInWords(total)}.`;
}

/** Said when the sample total cannot be given. */
export function probeAmountUnavailable(): string {
  return 'The sample bill total is not available.';
}

/** The keypad test message; it ends by asking for the 1 key. */
export function probeConsentReadback(): string {
  return 'This is a keypad test. Nothing will be sent. When this message has finished, press 1.';
}

/**
 * Said once the keypad test message has been interrupted three times and is not read again by itself.
 * The test call has no keypad menu, so it names none.
 */
export function probeReadbackStopped(): string {
  return 'The message was interrupted three times, so nothing was sent. Press 7 to hear the message again, or 2 to cancel the keypad test.';
}

/** What happened to the key in the keypad test. */
export function probeConsentResult(result: ProbeConsentResult): string {
  return CONSENT_RESULT_LINES[result];
}

/** Said when the caller presses star to pause speech interpretation. */
export function probePaused(): string {
  return 'Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Press star to resume.';
}

/** Said when the caller presses star again to resume speech interpretation. */
export function probeResumed(): string {
  return 'Speech is on again.';
}

/** The end of the test call. */
export function probeGoodbye(): string {
  return 'That is the end of the test. Goodbye.';
}

/** Said, before ending the call, when the service is configured for the full conversation, which this build does not provide. */
export function fullFlowUnavailable(): string {
  return 'This is Hear My Cart, an automated AI assistant for a store simulation. The full conversation is not available yet. Goodbye.';
}
