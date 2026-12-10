import type { Intent, IntentRef, Sku } from '@hear-my-cart/contracts';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, expect } from 'vitest';

import {
  MAX_UTTERANCE_LENGTH,
  createFakeIntentProvider,
  redactForModel,
  type FakeIntentStep,
  type IntentContext,
  type IntentProvider,
} from '../../../../src/ai/index.js';
import { loadConfig, type AppConfig } from '../../../../src/config/index.js';
import {
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../../src/logging/index.js';
import type { BasketFacts, LineFacts, SpokenItem } from '../../../../src/services/facade.js';
import { createResolver } from '../../../../src/voice/dialog/resolve/index.js';
import type { Resolution, Resolver } from '../../../../src/voice/dialog/types.js';
import {
  SAMPLE_LINES,
  createFakeFacades,
  type FakeFacades,
  type FakeLineSeed,
} from '../../../../../../tests/support/fake-facade/index.js';
import { wholeWords } from '../queries/spoken.js';

/*
 * The resolver of one call over the fake facades, with the scriptable fake intent provider in
 * place of the model. The test says how the model answers each utterance, as a function of what
 * the model is sent: a correct model picks the candidate whose label names the item, and the
 * reply is validated as a model's would be. Time moves only on the fake scheduler.
 *
 * After each test, the logs of every harness it built are searched for the words the caller said,
 * and every utterance the model was asked about must have had a reply from the test.
 */

/** How the model answers one utterance, given what it is sent. */
export type ModelReply = (context: IntentContext) => FakeIntentStep;

export interface ReplyTiming {
  /** How long the model takes to answer, on the fake scheduler. */
  readonly delayMs?: number;
}

export interface ResolverHarnessOptions {
  /** The basket's lines. Default: the sample basket. */
  readonly lines?: readonly FakeLineSeed[];
  /** A provider to use instead of the fake one, built over the call's fake facades. */
  readonly intents?: (facades: FakeFacades) => IntentProvider;
}

export interface ResolverHarness {
  readonly facades: FakeFacades;
  readonly scheduler: FakeScheduler;
  readonly config: AppConfig;
  readonly resolver: Resolver;
  /** Every context sent to the model, oldest first. */
  readonly contexts: readonly IntentContext[];
  /** From now on the model answers this utterance with the reply. */
  model(utterance: string, reply: ModelReply): void;
  /** Resolves one final utterance on a live turn and lets the model's answer arrive. */
  say(utterance: string): Promise<Resolution>;
  /** Starts to resolve one final utterance and returns at once, with no time passing. */
  begin(utterance: string, signal?: AbortSignal): Promise<Resolution>;
  /** Waits, with no time passing, for a resolution that needs no time. */
  settle(pending: Promise<Resolution>): Promise<Resolution>;
  /** The line of an item on the bill. */
  line(sku: Sku): LineFacts;
  /** The basket as the call sees it now. */
  basket(): BasketFacts;
  /** How many drafts the call asked the draft facade to make. */
  draftsRequested(): number;
}

/** The time on the fake scheduler when every harness starts. */
const START_MS = 1_000_000;

/** How many turns of no time passing a resolution may take before a test gives up on it. */
const SETTLE_ROUNDS = 20;

interface Built {
  readonly capture: LineCapture;
  readonly utterances: readonly string[];
  readonly unanswered: readonly string[];
}

/** The harnesses built during the running test. */
const builtInThisTest: Built[] = [];

afterEach(() => {
  for (const built of builtInThisTest.splice(0)) {
    expectNoUtteranceLogged(built.capture, built.utterances);
    expect(built.unanswered, 'the model was asked about words the test gave no reply for').toEqual(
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

/** The utterance as the model is sent it, as a key for its reply. */
function replyKey(utterance: string): string {
  return wordsOf(redactForModel(utterance, MAX_UTTERANCE_LENGTH));
}

/**
 * Fails when the logs hold what the caller said: a whole utterance, or any three words of it in a
 * row.
 */
export function expectNoUtteranceLogged(capture: LineCapture, utterances: readonly string[]): void {
  const logged = ` ${wordsOf(capture.lines.join('\n'))} `;
  for (const utterance of utterances) {
    const words = wordsOf(utterance)
      .split(' ')
      .filter((word) => word.length > 0);
    if (words.length === 0) continue;
    const pieces =
      words.length <= 3
        ? [words.join(' ')]
        : words.slice(0, -2).map((_word, at) => words.slice(at, at + 3).join(' '));
    for (const piece of pieces) {
      expect(
        logged.includes(` ${piece} `),
        `the logs hold "${piece}" of what the caller said`,
      ).toBe(false);
    }
  }
}

function configForTests(): AppConfig {
  // Built at run time: a well-formed session secret, never a real one.
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('The default configuration was refused.');
  return loaded.config;
}

/** Lets a promise be watched without awaiting it. */
export function watch(pending: Promise<unknown>): () => boolean {
  let arrived = false;
  void pending.then(
    () => {
      arrived = true;
    },
    () => {
      arrived = true;
    },
  );
  return () => arrived;
}

export function createResolverHarness(options: ResolverHarnessOptions = {}): ResolverHarness {
  const scheduler = createFakeScheduler(START_MS);
  const capture = createLineCapture();
  const logger = createLogger({ level: 'trace', destination: capture.destination });
  const config = configForTests();
  const facades = createFakeFacades({ clock: scheduler, lines: options.lines ?? SAMPLE_LINES });

  const replies = new Map<string, ModelReply>();
  const contexts: IntentContext[] = [];
  const utterances: string[] = [];
  const unanswered: string[] = [];
  builtInThisTest.push({ capture, utterances, unanswered });

  const fake = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger,
    timeoutMs: config.timing.modelTimeoutMs,
    fallback: (context) => {
      contexts.push(context);
      const reply = replies.get(wordsOf(context.utterance));
      if (reply === undefined) {
        unanswered.push(context.utterance);
        return { kind: 'failure', failure: 'unavailable' };
      }
      return reply(context);
    },
  });

  const own = options.intents?.(facades);
  const intents: IntentProvider =
    own === undefined
      ? fake
      : {
          provider: own.provider,
          propose(context, signal) {
            contexts.push(context);
            return own.propose(context, signal);
          },
        };

  const resolver = createResolver({
    call: facades.callHandle,
    config,
    logger,
    clock: scheduler,
    scheduler,
    intents,
    facades,
  });

  const begin = (utterance: string, signal?: AbortSignal): Promise<Resolution> => {
    utterances.push(utterance);
    return resolver.resolve({ utterance, signal: signal ?? new AbortController().signal });
  };

  const settle = async (pending: Promise<Resolution>): Promise<Resolution> => {
    const arrived = watch(pending);
    for (let round = 0; round < SETTLE_ROUNDS && !arrived(); round += 1) {
      await scheduler.advanceByAsync(0);
    }
    if (!arrived()) throw new Error('The resolution did not arrive while no time passed.');
    return pending;
  };

  return {
    facades,
    scheduler,
    config,
    resolver,
    contexts,
    model(utterance, reply) {
      replies.set(replyKey(utterance), reply);
    },
    say: (utterance) => settle(begin(utterance)),
    begin,
    settle,
    line(sku) {
      const line = facades.register.line(sku);
      if (line === null) throw new Error(`No ${sku} is on the bill.`);
      return line;
    },
    basket() {
      const view = facades.query.view();
      if (!view.available) throw new Error(`The view is unavailable: ${view.reason}.`);
      return view;
    },
    draftsRequested() {
      return facades.calls.filter((call) => call.method === 'draft.create').length;
    },
  };
}

/* ------------------------------------------------------------------------------------------ *
 * Model replies
 * ------------------------------------------------------------------------------------------ */

function step(intent: Intent, timing: ReplyTiming): FakeIntentStep {
  return timing.delayMs === undefined
    ? { kind: 'intent', intent }
    : { kind: 'intent', intent, delayMs: timing.delayMs };
}

/** The references of the candidates whose labels name the item, as whole words. */
export function refsNaming(context: IntentContext, item: string): IntentRef[] {
  const pattern = wholeWords(item);
  return context.candidates.filter((candidate) => pattern.test(candidate.label)).map((c) => c.ref);
}

/** The first reference naming the item, or the first candidate's: for replies that are malformed anyway. */
export function someRefNaming(context: IntentContext, item: string): IntentRef {
  return refsNaming(context, item)[0] ?? context.candidates[0]?.ref ?? 'r1';
}

/** A reference that is not among the candidates sent. */
export function outsideRef(context: IntentContext): IntentRef {
  const sent = new Set(context.candidates.map((candidate) => candidate.ref));
  let number = context.candidates.length + 1;
  while (sent.has(`r${String(number)}`)) number += 1;
  return `r${String(number)}`;
}

/**
 * What a correct model answers about one item: the intent for the one candidate whose label names
 * it, or a clarification when no candidate or more than one does.
 */
export function aboutItem(
  item: string,
  build: (ref: IntentRef) => Intent,
  timing: ReplyTiming = {},
): ModelReply {
  return (context) => {
    const [ref, ...others] = refsNaming(context, item);
    if (ref === undefined || others.length > 0) return step({ kind: 'clarify' }, timing);
    return step(build(ref), timing);
  };
}

/** The model answers with this intent, whatever it is sent. */
export function replyWith(intent: Intent, timing: ReplyTiming = {}): ModelReply {
  return () => step(intent, timing);
}

/** The model answers with any value at all, validated as a model's reply is. */
export function replyRaw(build: (context: IntentContext) => unknown): ModelReply {
  return (context) => ({ kind: 'raw', value: build(context) });
}

/* ------------------------------------------------------------------------------------------ *
 * Checks of a resolution
 * ------------------------------------------------------------------------------------------ */

function shown(resolution: Resolution): string {
  return `the resolution was ${JSON.stringify(resolution)}`;
}

/** Fails unless the resolution is of this kind. */
export function expectKind<K extends Resolution['kind']>(
  resolution: Resolution,
  kind: K,
): asserts resolution is Extract<Resolution, { readonly kind: K }> {
  expect(resolution.kind, shown(resolution)).toBe(kind);
}

/** Fails unless the resolution asks which item is meant; gives the items it offers. */
export function expectWhichItem(resolution: Resolution): readonly SpokenItem[] {
  expectKind(resolution, 'clarify');
  const { question } = resolution;
  expect(question.kind, shown(resolution)).toBe('whichItem');
  return question.kind === 'whichItem' ? question.items : [];
}

/** Fails unless every item offered is on the bill. */
export function expectOnlyItemsOnTheBill(
  harness: ResolverHarness,
  items: readonly SpokenItem[],
): void {
  const onBill = new Set(harness.basket().lines.map((line) => line.item.sku));
  const offBill = items.filter((item) => !onBill.has(item.sku)).map((item) => item.sku);
  expect(offBill, 'items offered that are not on the bill').toEqual([]);
}

/** Fails if the resolution is a change or the call asked for a draft. */
export function expectNothingDrafted(harness: ResolverHarness, resolution: Resolution): void {
  expect(resolution.kind, shown(resolution)).not.toBe('change');
  expect(harness.draftsRequested(), 'drafts the call asked for').toBe(0);
}

/** True for a removal, which may be proposed as a removal or as quantity zero. */
export function isRemoval(proposal: Proposal): boolean {
  return proposal.kind === 'remove' || (proposal.kind === 'setQuantity' && proposal.quantity === 0);
}

/** The sample basket with filter coffee scanned too: both coffees are on the bill. */
export const BOTH_COFFEES: readonly FakeLineSeed[] = [
  ...SAMPLE_LINES,
  { sku: 'COF-F', quantity: 1 },
];
