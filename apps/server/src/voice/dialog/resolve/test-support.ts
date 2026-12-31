import {
  CallHandleSchema,
  MAX_QUANTITY,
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
import type { BasketView, QueryFacade, SpokenItem } from '../../../services/facade.js';
import type { Resolution, Resolver } from '../types.js';
import { createResolver, resolutionText } from './index.js';
import { numberAt, readWords } from './words.js';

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
    /** Changes the view that the resolver itself reads, for example to one without the store's list. */
    readonly seen?: (view: BasketView) => BasketView;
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
      const view = facades.query.view();
      return options.seen?.(view) ?? view;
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

/* Everything a sentence gives, whatever change a reply proposes for it. */

/** What comes out as a change: the quantity that remains, zero for a removal, or a review. */
export type Change = number | 'price' | 'discount';
/** What a proposal ends in when it gives no change. */
export type Otherwise =
  | 'howMany'
  | 'which'
  | 'recover'
  | 'limit'
  | 'notOnBill'
  | 'notARequest'
  | 'notAllHeard'
  | 'noChange'
  | 'noOwnPrice'
  | 'declined';
export interface Gives {
  readonly changes: readonly Change[];
  readonly otherwise: readonly Otherwise[];
}

export const REMOVES: Gives = { changes: [0], otherwise: ['howMany', 'recover'] };
export const leaves = (quantity: number): Gives => ({
  changes: [quantity],
  otherwise: ['howMany', 'recover'],
});
/** An item and a number alone: that number is read back, and any other proposal is asked about. */
export const counts = (quantity: number): Gives => ({
  changes: [quantity],
  otherwise: ['howMany'],
});
export const ASKS_HOW_MANY: Gives = { changes: [], otherwise: ['howMany', 'recover'] };
export const CHECKS_PRICE: Gives = { changes: ['price'], otherwise: ['noOwnPrice', 'recover'] };
export const CHECKS_DISCOUNT: Gives = {
  changes: ['discount'],
  otherwise: ['noOwnPrice', 'recover'],
};
/** A check that does not say of what: the readback says which one is proposed. */
export const CHECKS_EITHER: Gives = { changes: ['price', 'discount'], otherwise: ['recover'] };
/** A change that does not say of what: a quantity is asked for, and a review is read back. */
export const CHANGES_SOMETHING: Gives = { changes: ['price', 'discount'], otherwise: ['howMany'] };
export const NO_REQUEST: Gives = { changes: [], otherwise: ['notARequest'] };
export const ASKS_WHICH: Gives = { changes: [], otherwise: ['which'] };
export const NOT_ALL_HEARD: Gives = { changes: [], otherwise: ['notAllHeard'] };
/** Words that may put the talk aside as well as an item. */
export const SETTLES_NOTHING: Gives = { changes: [], otherwise: ['recover'] };

/** An item of the catalog, with its quantity on the bill of `COFFEE_AT_THREE`. */
export interface Subject {
  readonly label: string;
  readonly sku: string;
  readonly on: number;
}
export const COFFEE: Subject = { label: 'Instant coffee', sku: 'COF-I', on: 3 };
export const FILTER: Subject = { label: 'Filter coffee', sku: 'COF-F', on: 1 };
export const BREAD: Subject = { label: 'Bread', sku: 'BRD', on: 1 };
export const RICE: Subject = { label: 'Rice', sku: 'RIC', on: 1 };
export const TEA: Subject = { label: 'Tea', sku: 'TEA', on: 1 };

/** Every change a reply may propose for a line, with the change it is once it is worked out. */
const everyProposalFor = (
  { label }: Subject,
  on: number,
): readonly (readonly [Change, Answer])[] => [
  [0, removal(label)],
  ...[0, 1, 2, 3].map((quantity) => [quantity, setTo(label, quantity)] as const),
  ...[-2, -1, 1, 2].map((delta) => [on + delta, changeBy(label, delta)] as const),
  ['price', reviewOf(label, 'price')],
  ['discount', reviewOf(label, 'discount')],
];

/** The change of a resolution, checked to be for the line of the item; null when it is none. */
export function changeIn(h: Harness, resolution: Resolution, { sku }: Subject): Change | null {
  if (resolution.kind !== 'change') return null;
  const { lineId, proposal } = resolution.change;
  expect(lineId).toBe(h.lineOf(sku));
  switch (proposal.kind) {
    case 'remove':
      return 0;
    case 'setQuantity':
      return proposal.quantity;
    case 'priceReview':
      return 'price';
    case 'discountReview':
      return 'discount';
  }
}

export function otherwiseOf(resolution: Resolution): string {
  switch (resolution.kind) {
    case 'refuse':
      return resolution.reason;
    case 'clarify':
      return resolution.question.kind === 'whichItem' ? 'which' : 'howMany';
    case 'recover':
      return resolution.reason === 'clarificationLimit' ? 'limit' : 'recover';
    default:
      return resolution.kind;
  }
}

/** The items of the sample basket, each with its quantity there. */
export const ON_BILL: readonly Subject[] = [{ ...COFFEE, on: 2 }, RICE, BREAD, TEA];

/** Every number the words hold that a reply may propose as a quantity: 1 and 60 for "one sixty". */
function numbersSaid(words: string): readonly number[] {
  const { tokens } = readWords(words);
  const values = tokens.map((_token, at) => numberAt(tokens, at)?.value ?? 0);
  return [...new Set(values)].filter((value) => value > 0 && value <= MAX_QUANTITY);
}

/**
 * Every change that comes out for the words, whatever a reply proposes for any item on the bill, as
 * the name of the item and what it is changed to: none for words that ask for nothing. Every number
 * the words hold is proposed as a quantity too. `begin` starts the call each proposal is made on.
 */
export async function changesFrom(
  words: string,
  begin: () => Promise<Harness> = () => Promise.resolve(harness()),
): Promise<readonly string[]> {
  const changes = new Set<string>();
  const said = numbersSaid(words);
  for (const item of ON_BILL) {
    const ofNumbers = said.map((quantity) => [quantity, setTo(item.label, quantity)] as const);
    for (const [proposed, answer] of [...everyProposalFor(item, item.on), ...ofNumbers]) {
      const h = await begin();
      h.answer(answer);
      const change = changeIn(h, await h.say(words), item);
      if (change === null) continue;
      // What comes out is what was proposed, or nothing.
      expect(change, words).toBe(proposed);
      changes.add(`${item.label}: ${String(change)}`);
    }
  }
  return [...changes];
}

/** What comes out for one proposal, as the item's name and what it is changed to, or what else. */
export async function changeFrom(words: string, item: Subject, change: Change): Promise<string> {
  const h = harness();
  const answers: Readonly<Record<string, Answer>> = {
    price: reviewOf(item.label, 'price'),
    discount: reviewOf(item.label, 'discount'),
    0: removal(item.label),
  };
  h.answer(answers[change] ?? setTo(item.label, Number(change)));
  const resolution = await h.say(words);
  const got = changeIn(h, resolution, item);
  return got === null ? otherwiseOf(resolution) : `${item.label}: ${String(got)}`;
}

/** Verbs in the sample requests that no list of the resolver holds. */
const UNLISTED_VERB =
  /\b(?:zap|nix|junk|trash|boot|shelve|unscan|kill|scrub|scratch|yeet|whack|unlist)\b/iu;

/**
 * Tries every proposal on the words of a request: the change they ask for comes out, and no other
 * does. After a verb that no list holds, and where the caller says that something is to be checked
 * and not what (`open`), another change of the same item may come out, as it was proposed: then only
 * the readback tells the caller which it is.
 */
export async function expectOnly(
  words: string,
  item: Subject,
  change: Change,
  open = false,
): Promise<void> {
  const meant = `${item.label}: ${String(change)}`;
  expect(await changeFrom(words, item, change), words).toBe(meant);
  const others = (await changesFrom(words)).filter((one) => one !== meant);
  const ofItem = (one: string): boolean => one.startsWith(`${item.label}: `);
  const mayDiffer = open || UNLISTED_VERB.test(words);
  expect(mayDiffer ? others.filter((one) => !ofItem(one)) : others, words).toEqual([]);
}

/** Says the words once for each proposal, each on a call of its own that `begin` starts. */
export async function expectGives(
  words: string,
  item: Subject,
  gives: Gives,
  begin: () => Promise<Harness>,
  on = item.on,
): Promise<void> {
  const otherwise = new Set<string>();
  for (const [proposed, answer] of everyProposalFor(item, on)) {
    const h = await begin();
    h.answer(answer);
    const resolution = await h.say(words);
    const change = changeIn(h, resolution, item);
    expect(change, `${words} (${String(proposed)})`).toBe(
      gives.changes.includes(proposed) ? proposed : null,
    );
    if (change === null) otherwise.add(otherwiseOf(resolution));
  }
  expect([...otherwise].sort(), words).toEqual([...gives.otherwise].sort());
}
