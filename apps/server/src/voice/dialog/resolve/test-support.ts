import {
  CallHandleSchema,
  type Intent,
  type IntentProposal,
  type LineId,
} from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, expect } from 'vitest';

import {
  SAMPLE_LINES,
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import {
  createFakeIntentProvider,
  defaultFakeIntent,
  type FakeIntentProvider,
  type FakeIntentStep,
  type IntentContext,
  type IntentProvider,
} from '../../../ai/index.js';
import { loadConfig, type AppConfig } from '../../../config/index.js';
import { createLineCapture, createLogger, type LineCapture } from '../../../logging/index.js';
import type { QueryFacade, SpokenItem } from '../../../services/facade.js';
import type { Resolution, Resolver } from '../types.js';
import { createResolver, resolutionText } from './index.js';

/*
 * The resolver of one call, on the fake facades, the fake scheduler and an intent provider: the
 * scriptable fake (its built-in keyword rules, or an answer chosen by candidate label), or a
 * hand-written stub for replies the fake would refuse to give. Every test that calls
 * `checkEveryHarness` also checks that the resolver made no call to the draft, request or session
 * facades, and that no log line holds what the caller said or an item's name. Nothing here is used
 * by production code.
 */

export const BOTH_COFFEES = [...SAMPLE_LINES, { sku: 'COF-F', quantity: 1 }];

/** Item words that must never appear in a log line. */
const ITEM_WORDS = /\b(?:coffee|instant|filter|bread|rice|tea|packets?|loaf|loaves|bags?|box)\b/i;

export const CLARIFY: Intent = { kind: 'clarify' };

function configFor(): AppConfig {
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('expected a configuration');
  return loaded.config;
}

/** The reference of the candidate whose label starts with `label`, or undefined. */
export function refOf(context: IntentContext, label: string): string | undefined {
  return context.candidates.find((candidate) =>
    candidate.label.toLowerCase().startsWith(label.toLowerCase()),
  )?.ref;
}

/** The reference of the candidate whose label starts with `label`; the test fails without one. */
export function ref(context: IntentContext, label: string): string {
  const found = refOf(context, label);
  if (found === undefined) throw new Error('expected that candidate');
  return found;
}

/** What the provider answers, given the context it received. */
export type Answer = (context: IntentContext) => Intent | FakeIntentStep;

const isStep = (value: Intent | FakeIntentStep): value is FakeIntentStep =>
  value.kind === 'intent' || value.kind === 'raw' || value.kind === 'failure';

/** A provider written by hand: it answers whatever the test gives, valid or not. */
export function stub(
  answer: (context: IntentContext, signal: AbortSignal) => IntentProposal | Promise<IntentProposal>,
): IntentProvider {
  return {
    provider: 'fake',
    propose: (context, signal) => Promise.resolve(answer(context, signal)),
  };
}

/** A stub that proposes the given intent as valid, whatever it holds. */
export const proposing = (make: (context: IntentContext) => unknown): IntentProvider =>
  stub((context) => ({ ok: true, intent: make(context) }) as IntentProposal);

export interface Harness {
  readonly facades: FakeFacades;
  readonly scheduler: FakeScheduler;
  readonly fake: FakeIntentProvider;
  readonly resolver: Resolver;
  readonly capture: LineCapture;
  /** Every context sent to the provider, in order. */
  readonly sent: IntentContext[];
  /** Everything the caller said, in order. */
  readonly said: string[];
  /** Replaces what the fake answers. */
  answer(answer: Answer | undefined): void;
  say(utterance: string, signal?: AbortSignal): Promise<Resolution>;
  /** The line ID of a SKU on the bill now. */
  lineOf(sku: string): LineId;
  /** The catalog item of a SKU, as the view speaks it. */
  item(sku: string): SpokenItem;
  /** The words the resolution is said with. */
  words(resolution: Resolution): string | null;
  /** The facade calls the test made itself, through `act`. */
  readonly ownCalls: FakeFacades['calls'][number][];
  /** Runs a step in which the test, not the resolver, calls the facades; its calls are recorded. */
  act(step: (facades: FakeFacades) => void): void;
}

const harnessesOfThisTest: Harness[] = [];

/**
 * After each test of the file that calls this, checks every harness the test made: the resolver
 * only reads the view (it never drafts, sends, pairs or closes anything: every recorded call is one
 * the test made itself), and no log line holds an item's name or anything the caller said.
 */
export function checkEveryHarness(): void {
  afterEach(() => {
    for (const h of harnessesOfThisTest.splice(0)) {
      expect(h.facades.calls).toEqual(h.ownCalls);
      const logged = h.capture.textWithoutLoggerNumbers();
      expect(logged).not.toMatch(ITEM_WORDS);
      for (const utterance of h.said) {
        expect(logged.toLowerCase()).not.toContain(utterance.toLowerCase());
      }
    }
  });
}

export function harness(
  options: {
    readonly lines?: Parameters<typeof createFakeFacades>[0]['lines'];
    readonly start?: 'linked' | 'solo' | 'unpaired';
    readonly answer?: Answer;
    readonly provider?: IntentProvider;
    /**
     * Runs inside each read of the view that the resolver itself makes, before the view is read,
     * with the number of that read: as a real query facade does when a read makes a gap whole and
     * tells its listeners so while the read runs.
     */
    readonly duringRead?: (read: number, facades: FakeFacades) => void;
  } = {},
): Harness {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  const handle = CallHandleSchema.parse('resolvecall');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const config = configFor();
  const facades = createFakeFacades({
    clock: scheduler,
    call: handle,
    ...(options.lines === undefined ? {} : { lines: options.lines }),
    ...(options.start === undefined ? {} : { start: options.start }),
  });
  let answer = options.answer;
  const fake = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger,
    timeoutMs: config.timing.modelTimeoutMs,
    // With no answer set, the built-in keyword rules answer.
    fallback: (context) => {
      const given = answer === undefined ? defaultFakeIntent(context) : answer(context);
      return isStep(given) ? given : { kind: 'intent', intent: given };
    },
  });
  const inner: IntentProvider = options.provider ?? fake;
  const sent: IntentContext[] = [];
  const said: string[] = [];
  const ownCalls: FakeFacades['calls'][number][] = [];
  const intents: IntentProvider = {
    provider: inner.provider,
    propose(context, signal) {
      sent.push(context);
      return inner.propose(context, signal);
    },
  };
  let reads = 0;
  const query: QueryFacade = {
    view() {
      reads += 1;
      options.duringRead?.(reads, facades);
      return facades.query.view();
    },
    onNotice: (listener) => facades.query.onNotice(listener),
    close() {
      facades.query.close();
    },
  };
  const resolver = createResolver({
    call: handle,
    config,
    logger,
    clock: scheduler,
    scheduler,
    intents,
    facades: { query, draft: facades.draft, request: facades.request, session: facades.session },
  });
  const h: Harness = {
    facades,
    scheduler,
    fake,
    resolver,
    capture,
    sent,
    said,
    answer(next) {
      answer = next;
    },
    say(utterance, signal = new AbortController().signal) {
      said.push(utterance);
      return resolver.resolve({ utterance, signal });
    },
    lineOf(sku) {
      const line = facades.register.line(sku);
      if (line === null) throw new Error('expected a line on the bill');
      return line.lineId;
    },
    item(sku) {
      const view = facades.query.view();
      if (!view.available) throw new Error('expected a view with facts');
      const found = view.catalog.find((item) => item.sku === sku);
      if (found === undefined) throw new Error('expected a catalog item');
      return found;
    },
    words(resolution) {
      return resolutionText(facades.query.view(), resolution);
    },
    ownCalls,
    act(step) {
      const before = facades.calls.length;
      step(facades);
      ownCalls.push(...facades.calls.slice(before));
    },
  };
  harnessesOfThisTest.push(h);
  return h;
}

/** The last context sent to the provider. */
export function lastSent(h: Harness): IntentContext {
  const context = h.sent.at(-1);
  if (context === undefined) throw new Error('expected a request to the provider');
  return context;
}

export const whichItem = (items: readonly SpokenItem[]): Resolution => ({
  kind: 'clarify',
  question: { kind: 'whichItem', items },
});

/** The recovery prompt for a reply that cannot be used. */
export const UNUSABLE: Resolution = { kind: 'recover', reason: 'invalid' };

/* Worst-case replies, scripted by the label of the item they name. */
export const removal =
  (label: string): Answer =>
  (context) => ({ kind: 'removeDraft', ref: ref(context, label) });
export const setTo =
  (label: string, absoluteQuantity: number): Answer =>
  (context) => ({ kind: 'quantityDraft', ref: ref(context, label), absoluteQuantity });
export const changeBy =
  (label: string, delta: number): Answer =>
  (context) => ({ kind: 'relativeQuantityDraft', ref: ref(context, label), delta });
export const reviewOf =
  (label: string, subject: 'price' | 'discount'): Answer =>
  (context) => ({ kind: 'reviewDraft', ref: ref(context, label), subject });
export const askingAbout =
  (label: string, field: 'quantity' | 'linePrice' | 'unitPrice'): Answer =>
  (context) => ({ kind: 'query', field, ref: ref(context, label) });

/** The sample basket with instant coffee at three. */
export const COFFEE_AT_THREE = SAMPLE_LINES.map((line) =>
  line.sku === 'COF-I' ? { ...line, quantity: 3 } : line,
);

/** "How many should remain?" about one item. */
export const howMany = (item: SpokenItem): Resolution => ({
  kind: 'clarify',
  question: { kind: 'howManyRemain', item },
});
