import type { Intent, IntentRef, Sku } from '@hear-my-cart/contracts';
import { afterEach, expect } from 'vitest';

import {
  MAX_UTTERANCE_LENGTH,
  redactForModel,
  type FakeIntentStep,
  type IntentContext,
} from '../../../../src/ai/index.js';
import type { LineFacts } from '../../../../src/services/facade.js';
import type { ConversationHarness } from '../../../../src/voice/dialog/controller/test-support.js';

/*
 * What the conversation tests share. Each call is the controller's test call: a real call session
 * and consent gate, the real dialog modules with the real resolver, fake facades over an in-memory
 * basket, and a fake clock.
 *
 * The call's intent provider is the scriptable fake. Candidate references are short-lived and their
 * order is the call's own choice, so each reply is written as a function of what the call sent the
 * model: it finds an item's reference by the item's label, as an honest model would. An utterance
 * that reaches the model with no reply in the test is answered as unavailable, and fails the test
 * afterwards.
 */

/** Long enough for a turn's answer to be acted on and said: past every coalescing and quiet window. */
export const TURN_MS = 5_000;

/**
 * The feed-loss notice, word for word. A staffed call says it by itself, once, as the register's
 * source turns stale, before any line that waits then. It says nothing by itself for a gap.
 */
export const FEED_LOSS =
  'There is a connection problem. I cannot give current bill details right now.';

/** How the model answers one question, given what the call sent it. */
export type ModelReply = (context: IntentContext) => FakeIntentStep;

export interface ReplyTiming {
  /** How long the model takes to answer, on the call's fake clock. */
  readonly delayMs?: number;
}

/** The test's side of the call's intent provider. */
export interface CallModel {
  /** Answers every later question with these words, whatever their case, spacing and punctuation. */
  answer(utterance: string, reply: ModelReply): void;
  /** Everything the call sent the model, oldest first. */
  readonly contexts: readonly IntentContext[];
}

const UNAVAILABLE: FakeIntentStep = { kind: 'failure', failure: 'unavailable' };

/** For each model scripted in the running test, the words it was asked about with no reply. */
const unansweredInThisTest: string[][] = [];

afterEach(() => {
  for (const unanswered of unansweredInThisTest.splice(0)) {
    expect(unanswered, 'the call asked the model about words the test gave no reply for').toEqual(
      [],
    );
  }
});

/** Lower case words, without punctuation, one space apart. */
function wordsOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** A pattern that finds a phrase as whole words, ignoring case and spacing. */
function wholeWords(phrase: string): RegExp {
  const words = phrase
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(?<![\\p{L}\\p{N}])${words.join('\\s+')}(?![\\p{L}\\p{N}])`, 'iu');
}

/**
 * Puts the test's replies in front of the call's fake provider. Each reply is built from the
 * context of the question and queued just before the provider takes it, so the step queued is the
 * step this question gets. Everything else about the question (the timeout, the validation, the
 * log line) is the provider's own.
 */
export function scriptModel(h: ConversationHarness): CallModel {
  const replies = new Map<string, ModelReply>();
  const contexts: IntentContext[] = [];
  const unanswered: string[] = [];
  unansweredInThisTest.push(unanswered);

  const { intents } = h;
  const propose = intents.propose.bind(intents);
  intents.propose = (context, signal) => {
    contexts.push(context);
    const reply = replies.get(wordsOf(context.utterance));
    if (reply === undefined) unanswered.push(context.utterance);
    intents.clearScript();
    intents.script(context.utterance, reply === undefined ? UNAVAILABLE : reply(context));
    return propose(context, signal);
  };

  return {
    answer(utterance, reply) {
      replies.set(wordsOf(redactForModel(utterance, MAX_UTTERANCE_LENGTH)), reply);
    },
    contexts,
  };
}

function step(intent: Intent, timing: ReplyTiming): FakeIntentStep {
  return timing.delayMs === undefined
    ? { kind: 'intent', intent }
    : { kind: 'intent', intent, delayMs: timing.delayMs };
}

/** The references of the candidates whose labels name the item, as whole words. */
export function refsNaming(context: IntentContext, item: string): IntentRef[] {
  const pattern = wholeWords(item);
  return context.candidates
    .filter((candidate) => pattern.test(candidate.label))
    .map((candidate) => candidate.ref);
}

/**
 * What an honest model answers about one item: the intent `build` makes for the one candidate whose
 * label names it, or a clarification when no candidate or more than one does.
 */
export function aboutItem(
  item: string,
  build: (ref: IntentRef) => Intent,
  timing: ReplyTiming = {},
): ModelReply {
  return (context) => {
    const [ref, ...others] = refsNaming(context, item);
    return step(ref === undefined || others.length > 0 ? { kind: 'clarify' } : build(ref), timing);
  };
}

/** A reply with this intent, whatever the call sent. */
export function replyWith(intent: Intent, timing: ReplyTiming = {}): ModelReply {
  return () => step(intent, timing);
}

/** The line of an item on the bill, as the register holds it now, whether or not the view can say. */
export function lineOf(h: ConversationHarness, sku: Sku): LineFacts {
  const line = h.fakes.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line;
}

/** The methods of the facade calls recorded after the first `mark` calls, in order. */
export function callsSince(h: ConversationHarness, mark: number): string[] {
  return h.fakes.calls.slice(mark).map((call) => call.method);
}
