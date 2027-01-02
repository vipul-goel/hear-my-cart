import type { IntentProposal } from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import basket from '../../../../../fixtures/basket.json' with { type: 'json' };
import utterances from '../../../../../fixtures/utterances.json' with { type: 'json' };
import { createLineCapture, createLogger, type LineCapture } from '../../logging/index.js';
import { checkEveryHarness, harness } from '../../voice/dialog/resolve/test-support.js';
import { buildIntentContext, isStoreRef } from '../context/index.js';
import type { IntentContext, RedactedText } from '../types.js';
import { createFakeIntentProvider, type FakeIntentProvider } from './index.js';

/*
 * The fake provider is exercised with hand-made contexts. Its text fields are cast here because
 * these tests are about the fake, not about redaction; the context builder has its own tests.
 */

const TIMEOUT_MS = 3000;

const text = (value: string): RedactedText => value as RedactedText;

function context(
  utterance: string,
  labels: readonly string[] = ['Instant coffee 200 g', 'Filter coffee 500 g'],
): IntentContext {
  return {
    utterance: text(utterance),
    candidates: labels.map((label, index) => ({
      ref: `r${String(index + 1)}`,
      label: text(label),
    })),
    recentTurns: [],
    pendingClarification: null,
  };
}

interface Setup {
  readonly fake: FakeIntentProvider;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
}

function setup(): Setup {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  const logger = createLogger({ level: 'trace', destination: capture.destination });
  const fake = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger,
    timeoutMs: TIMEOUT_MS,
  });
  return { fake, scheduler, capture };
}

const live = (): AbortSignal => new AbortController().signal;

/** Tracks whether a promise has settled, without awaiting it. */
function track(promise: Promise<IntentProposal>): { readonly value: IntentProposal | undefined } {
  const state: { value: IntentProposal | undefined } = { value: undefined };
  void promise.then((value) => {
    state.value = value;
  });
  return state;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('fake intent provider: scripting', () => {
  it('[F04] answers a scripted utterance with its scripted intent', async () => {
    const { fake } = setup();
    fake.script('how much is the instant coffee', {
      kind: 'intent',
      intent: { kind: 'query', field: 'unitPrice', ref: 'r1' },
    });
    await expect(fake.propose(context('how much is the instant coffee'), live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'query', field: 'unitPrice', ref: 'r1' },
    });
  });

  it('[F04] matches a script regardless of case and spacing', async () => {
    const { fake } = setup();
    fake.script('  What IS the   total ', { kind: 'intent', intent: { kind: 'help' } });
    await expect(fake.propose(context('what is the total'), live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'help' },
    });
  });

  it('[F04] uses queued steps in order, then falls back to the built-in rules', async () => {
    const { fake } = setup();
    fake.script(
      'what is the total',
      { kind: 'intent', intent: { kind: 'repeat' } },
      { kind: 'failure', failure: 'refused' },
    );
    expect(fake.pendingSteps()).toBe(2);
    await expect(fake.propose(context('what is the total'), live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'repeat' },
    });
    await expect(fake.propose(context('what is the total'), live())).resolves.toEqual({
      ok: false,
      failure: 'refused',
    });
    expect(fake.pendingSteps()).toBe(0);
    await expect(fake.propose(context('what is the total'), live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'query', field: 'total' },
    });
  });

  it('[F04] keeps scripts per utterance apart', async () => {
    const { fake } = setup();
    fake.script('first', { kind: 'intent', intent: { kind: 'help' } });
    fake.script('second', { kind: 'intent', intent: { kind: 'stopWatch' } });
    await expect(fake.propose(context('second'), live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'stopWatch' },
    });
    await expect(fake.propose(context('first'), live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'help' },
    });
  });

  it('[F04] forgets queued steps on clearScript', async () => {
    const { fake } = setup();
    fake.script('repeat that', { kind: 'failure', failure: 'unavailable' });
    fake.clearScript();
    expect(fake.pendingSteps()).toBe(0);
    await expect(fake.propose(context('repeat that'), live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'repeat' },
    });
  });

  it('[F04] returns each scripted failure as it is', async () => {
    const { fake } = setup();
    for (const failure of ['timeout', 'invalid', 'refused', 'unavailable'] as const) {
      fake.script('anything', { kind: 'failure', failure });
      await expect(fake.propose(context('anything'), live())).resolves.toEqual({
        ok: false,
        failure,
      });
    }
  });

  it('[F04] counts every call to propose, including aborted ones', async () => {
    const { fake } = setup();
    expect(fake.calls).toBe(0);
    await fake.propose(context('help'), live());
    const controller = new AbortController();
    controller.abort();
    await fake.propose(context('help'), controller.signal);
    expect(fake.calls).toBe(2);
  });

  it('[F04] uses a custom fallback when one is given', async () => {
    const scheduler = createFakeScheduler();
    const capture = createLineCapture();
    const fake = createFakeIntentProvider({
      clock: scheduler,
      scheduler,
      logger: createLogger({ destination: capture.destination }),
      timeoutMs: TIMEOUT_MS,
      fallback: () => ({ kind: 'failure', failure: 'unavailable' }),
    });
    await expect(fake.propose(context('help'), live())).resolves.toEqual({
      ok: false,
      failure: 'unavailable',
    });
  });
});

describe('fake intent provider: malformed and invalid answers', () => {
  const malformed: readonly (readonly [string, unknown])[] = [
    ['undefined', undefined],
    ['null', null],
    ['a string', '{"kind":"help"}'],
    ['a number', 7],
    ['an array', [{ kind: 'help' }]],
    ['an empty object', {}],
    ['an unknown kind', { kind: 'pay' }],
    ['a query with no field', { kind: 'query' }],
    ['a query with an unknown field', { kind: 'query', field: 'barcode', ref: 'r1' }],
    ['a quantity above 99', { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 100 }],
    ['a negative quantity', { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: -1 }],
    ['a fractional quantity', { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 1.5 }],
    ['a quantity as text', { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: '2' }],
    ['a zero change', { kind: 'relativeQuantityDraft', ref: 'r1', delta: 0 }],
    ['a removal without a reference', { kind: 'removeDraft' }],
    ['a review without a subject', { kind: 'reviewDraft', ref: 'r1' }],
  ];

  it.each(malformed)(
    '[T12] a scripted malformed value (%s) gives invalid',
    async (_label, value) => {
      const { fake } = setup();
      fake.script('change it', { kind: 'raw', value });
      await expect(fake.propose(context('change it'), live())).resolves.toEqual({
        ok: false,
        failure: 'invalid',
      });
    },
  );

  it('[T15] a scripted value with an unknown property gives invalid', async () => {
    const { fake } = setup();
    fake.script('remove the instant coffee', {
      kind: 'raw',
      value: { kind: 'removeDraft', ref: 'r1', confirmed: true },
    });
    await expect(fake.propose(context('remove the instant coffee'), live())).resolves.toEqual({
      ok: false,
      failure: 'invalid',
    });
  });

  it('[F04] a scripted intent naming an invented reference gives invalid', async () => {
    const { fake } = setup();
    fake.script('remove the tea', { kind: 'intent', intent: { kind: 'removeDraft', ref: 'r9' } });
    await expect(fake.propose(context('remove the tea'), live())).resolves.toEqual({
      ok: false,
      failure: 'invalid',
    });
  });

  it('[F04] a scripted well-formed raw value is accepted after validation', async () => {
    const { fake } = setup();
    fake.script('make the filter coffee three', {
      kind: 'raw',
      value: { kind: 'quantityDraft', ref: 'r2', absoluteQuantity: 3 },
    });
    await expect(fake.propose(context('make the filter coffee three'), live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'quantityDraft', ref: 'r2', absoluteQuantity: 3 },
    });
  });
});

describe('fake intent provider: delay, timeout and abort', () => {
  it('[T12] answers a delayed step only when the scheduler reaches the delay', async () => {
    const { fake, scheduler } = setup();
    fake.script('help', { kind: 'intent', intent: { kind: 'help' }, delayMs: 1200 });
    const result = track(fake.propose(context('help'), live()));
    await scheduler.advanceByAsync(1199);
    expect(result.value).toBeUndefined();
    await scheduler.advanceByAsync(1);
    expect(result.value).toEqual({ ok: true, intent: { kind: 'help' } });
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[T12] a step slower than the model timeout gives timeout, with no real timer or wait', async () => {
    const { fake, scheduler } = setup();
    const realTimer = vi.spyOn(globalThis, 'setTimeout');
    fake.script('help', { kind: 'intent', intent: { kind: 'help' }, delayMs: 10_000 });
    const result = track(fake.propose(context('help'), live()));
    await scheduler.advanceByAsync(TIMEOUT_MS - 1);
    expect(result.value).toBeUndefined();
    await scheduler.advanceByAsync(1);
    expect(result.value).toEqual({ ok: false, failure: 'timeout' });
    // The slow answer's own timer is cancelled with the request.
    expect(scheduler.pendingCount()).toBe(0);
    expect(realTimer).not.toHaveBeenCalled();
  });

  it('[T12] a step delayed exactly to the timeout gives timeout', async () => {
    const { fake, scheduler } = setup();
    fake.script('help', { kind: 'intent', intent: { kind: 'help' }, delayMs: TIMEOUT_MS });
    const result = track(fake.propose(context('help'), live()));
    await scheduler.advanceByAsync(TIMEOUT_MS);
    expect(result.value).toEqual({ ok: false, failure: 'timeout' });
  });

  it('[F08] an already aborted signal gives unavailable and uses no scripted step', async () => {
    const { fake, scheduler } = setup();
    fake.script('help', { kind: 'intent', intent: { kind: 'repeat' } });
    const controller = new AbortController();
    controller.abort();
    await expect(fake.propose(context('help'), controller.signal)).resolves.toEqual({
      ok: false,
      failure: 'unavailable',
    });
    expect(fake.pendingSteps()).toBe(1);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F08] a signal aborted while waiting gives unavailable at once and cancels every timer', async () => {
    const { fake, scheduler } = setup();
    fake.script('help', { kind: 'intent', intent: { kind: 'help' }, delayMs: 2000 });
    const controller = new AbortController();
    const result = track(fake.propose(context('help'), controller.signal));
    await scheduler.advanceByAsync(500);
    controller.abort();
    await scheduler.advanceByAsync(0);
    expect(result.value).toEqual({ ok: false, failure: 'unavailable' });
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F08] a clock that throws never makes propose throw or reject', async () => {
    const scheduler = createFakeScheduler();
    const clock = {
      now: (): number => {
        throw new Error('the clock failed');
      },
    };
    const fake = createFakeIntentProvider({
      clock,
      scheduler,
      logger: createLogger({ destination: createLineCapture().destination }),
      timeoutMs: TIMEOUT_MS,
    });
    let result: Promise<IntentProposal> | undefined;
    expect(() => {
      result = fake.propose(context('help me'), live());
    }).not.toThrow();
    await expect(result).resolves.toEqual({ ok: true, intent: { kind: 'help' } });
  });

  it('[F08] an invalid scripted delay gives unavailable rather than an exception', async () => {
    const { fake } = setup();
    fake.script('help', { kind: 'intent', intent: { kind: 'help' }, delayMs: -5 });
    await expect(fake.propose(context('help'), live())).resolves.toEqual({
      ok: false,
      failure: 'unavailable',
    });
  });
});

describe('fake intent provider: built-in rules', () => {
  const cases: readonly (readonly [string, readonly string[], unknown])[] = [
    ['help me', ['Rice 5 kg'], { kind: 'help' }],
    ['can you repeat that', ['Rice 5 kg'], { kind: 'repeat' }],
    [
      'remove coffee',
      ['Instant coffee 200 g', 'Filter coffee 500 g'],
      { kind: 'clarify', change: 'item' },
    ],
    [
      'remove the instant coffee',
      ['Instant coffee 200 g', 'Filter coffee 500 g'],
      { kind: 'removeDraft', ref: 'r1' },
    ],
    [
      'remove it',
      ['Instant coffee 200 g', 'Filter coffee 500 g'],
      { kind: 'clarify', change: 'item' },
    ],
    [
      'make the rice 2',
      ['Rice 5 kg', 'Tea 250 g'],
      { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 2 },
    ],
    ['make it three', ['Rice 5 kg'], { kind: 'clarify', change: 'item' }],
    ['remove it', ['Rice 5 kg'], { kind: 'clarify', change: 'item' }],
    ['remove it', [], { kind: 'clarify', change: 'item' }],
    ['is there only one instant coffee', ['Instant coffee 200 g'], { kind: 'unsupported' }],
    ['is it two more rice', ['Rice 5 kg', 'Tea 250 g'], { kind: 'unsupported' }],
    ['did you remove the tea', ['Rice 5 kg', 'Tea 250 g'], { kind: 'unsupported' }],
    ['why only two tea', ['Rice 5 kg', 'Tea 250 g'], { kind: 'unsupported' }],
    ['remove the tea?', ['Rice 5 kg', 'Tea 250 g'], { kind: 'unsupported' }],
    ['make the rice 2 ?', ['Rice 5 kg', 'Tea 250 g'], { kind: 'unsupported' }],
    [
      'how many rice should be there',
      ['Rice 5 kg', 'Tea 250 g'],
      { kind: 'query', field: 'quantity', ref: 'r1' },
    ],
    [
      'does the tea have an offer?',
      ['Rice 5 kg', 'Tea 250 g'],
      { kind: 'query', field: 'discount', ref: 'r2' },
    ],
    [
      'one fewer tea',
      ['Rice 5 kg', 'Tea 250 g'],
      { kind: 'relativeQuantityDraft', ref: 'r2', delta: -1 },
    ],
    [
      'two more rice',
      ['Rice 5 kg', 'Tea 250 g'],
      { kind: 'relativeQuantityDraft', ref: 'r1', delta: 2 },
    ],
    [
      'fewer rice please',
      ['Rice 5 kg', 'Tea 250 g'],
      { kind: 'clarify', change: 'count', ref: 'r1' },
    ],
    ['any discounts', ['Rice 5 kg', 'Tea 250 g'], { kind: 'query', field: 'discount' }],
    [
      'is there an offer on the tea',
      ['Rice 5 kg', 'Tea 250 g'],
      { kind: 'query', field: 'discount', ref: 'r2' },
    ],
    ['what is the total', ['Rice 5 kg'], { kind: 'query', field: 'total' }],
    [
      'how much is the tea',
      ['Rice 5 kg', 'Tea 250 g'],
      { kind: 'query', field: 'linePrice', ref: 'r2' },
    ],
    [
      'how much is each tea',
      ['Rice 5 kg', 'Tea 250 g'],
      { kind: 'query', field: 'unitPrice', ref: 'r2' },
    ],
    ['how many rice', ['Rice 5 kg', 'Tea 250 g'], { kind: 'query', field: 'quantity', ref: 'r1' }],
    ['tell me a joke', ['Rice 5 kg'], { kind: 'unsupported' }],
  ];

  it.each(cases)('[F04] answers "%s" by keyword', async (utterance, labels, intent) => {
    const { fake } = setup();
    await expect(fake.propose(context(utterance, labels), live())).resolves.toEqual({
      ok: true,
      intent,
    });
  });

  it('[F04] resolves "that one" against a pending question about one item', async () => {
    const { fake } = setup();
    const question: IntentContext = {
      ...context('remove that one'),
      pendingClarification: { kind: 'whichItem', refs: ['r2'] },
    };
    await expect(fake.propose(question, live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'removeDraft', ref: 'r2' },
    });
  });

  const withTurns = (
    utterance: string,
    labels: readonly string[],
    turns: readonly string[],
  ): IntentContext => ({
    ...context(utterance, labels),
    recentTurns: turns.map((turn, index) => ({
      speaker: index % 2 === 0 ? 'service' : 'caller',
      text: text(turn),
    })),
  });

  it('[F04] resolves "it" from the most recent turn that names exactly one item', async () => {
    const { fake } = setup();
    const asked = withTurns(
      'make it three',
      ['Rice 5 kg', 'Tea 250 g'],
      ['Rice and tea are on the bill.', 'Tea 250 g, quantity one.'],
    );
    await expect(fake.propose(asked, live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'quantityDraft', ref: 'r2', absoluteQuantity: 3 },
    });
  });

  it('[F04] asks which item when the most recent turn naming an item names two', async () => {
    const { fake } = setup();
    const asked = withTurns(
      'remove it',
      ['Rice 5 kg', 'Tea 250 g'],
      ['Tea 250 g, quantity one.', 'Rice or tea, which one?'],
    );
    await expect(fake.propose(asked, live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'clarify', change: 'item' },
    });
  });

  it('[F04] asks which item when no turn names one, even with one item on the bill', async () => {
    const { fake } = setup();
    const asked = withTurns('remove it', ['Rice 5 kg'], ['Your total is ready.']);
    await expect(fake.propose(asked, live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'clarify', change: 'item' },
    });
  });

  it('[F04] prefers a pending question about one item over the recent turns', async () => {
    const { fake } = setup();
    const asked: IntentContext = {
      ...withTurns('remove it', ['Rice 5 kg', 'Tea 250 g'], ['Rice 5 kg, quantity two.']),
      pendingClarification: { kind: 'whichItem', refs: ['r2'] },
    };
    await expect(fake.propose(asked, live())).resolves.toEqual({
      ok: true,
      intent: { kind: 'removeDraft', ref: 'r2' },
    });
  });
});

describe('fake intent provider: the answer to a question that offered items of the store', () => {
  const INSTANT = 'Instant coffee 200 g';
  const FILTER = 'Filter coffee 200 g';
  const RICE = 'Rice 5 kg';
  const TEA = 'Tea 250 g';
  const WHICH = 'Which coffee do you mean: instant coffee or filter coffee?';
  const UNSUPPORTED = { kind: 'unsupported' };

  interface Said {
    readonly utterance: string;
    readonly onBill?: readonly string[];
    readonly inStore?: readonly string[];
    /** The caller's turn and the call's, in turns, oldest first. */
    readonly turns?: readonly string[];
    /** What the question that waits offered; null when none waits. */
    readonly offered?: readonly string[] | null;
  }

  /** What a call sends, by the code that it uses for that. By default no coffee is on the bill. */
  function sent({
    utterance,
    onBill = [RICE],
    inStore = [INSTANT, FILTER, TEA],
    turns = ['Add a coffee.', WHICH],
    offered = [INSTANT, FILTER],
  }: Said): IntentContext {
    const listed = (labels: readonly string[]) => labels.map((label) => ({ key: label, label }));
    return buildIntentContext({
      utterance,
      candidates: listed(onBill),
      storeItems: listed(inStore),
      recentTurns: turns.map((turn, index) => ({
        speaker: index % 2 === 0 ? 'caller' : 'service',
        text: turn,
      })),
      pendingClarification: offered === null ? null : { kind: 'whichItem', keys: offered },
    }).context;
  }

  const answerTo = async (asked: IntentContext): Promise<unknown> => {
    const proposal = await setup().fake.propose(asked, live());
    return proposal.ok ? proposal.intent : proposal;
  };
  const adding = (ref: string, quantity: number) => ({ kind: 'addDraft', ref, quantity });

  it.each([
    ['The filter one.', 'Add a coffee.', adding('s2', 1)],
    ['The instant one.', 'Add a coffee.', adding('s1', 1)],
    ['The filter one.', 'Add coffee.', adding('s2', 1)],
    ['The filter one.', 'Add two coffees.', adding('s2', 2)],
    ['The filter one.', 'Can I have a coffee?', adding('s2', 1)],
  ])('[F04] "%s" after "%s" completes the addition', async (utterance, before, intent) => {
    expect(await answerTo(sent({ utterance, turns: [before, WHICH] }))).toEqual(intent);
  });

  it.each([
    'How much is the coffee?',
    'Remove the coffee.',
    'Did you add a coffee?',
    "Don't add a coffee.",
    'Is there a discount on the coffee?',
  ])('[F04] "The filter one." is no addition after "%s"', async (before) => {
    const asked = sent({ utterance: 'The filter one.', turns: [before, WHICH] });
    expect(await answerTo(asked)).toEqual(UNSUPPORTED);
  });

  it('[F04] only the turn of the caller right before the question counts, and not an older wish', async () => {
    const turns = ['Add a coffee.', WHICH, 'How much is the coffee?', WHICH];
    expect(await answerTo(sent({ utterance: 'The filter one.', turns }))).toEqual(UNSUPPORTED);
  });

  it('[F04] "The filter one." is no addition without the turn before it, and none when no question waits', async () => {
    const utterance = 'The filter one.';
    expect(await answerTo(sent({ utterance, turns: [] }))).toEqual(UNSUPPORTED);
    expect(await answerTo(sent({ utterance, offered: null }))).toEqual(UNSUPPORTED);
  });

  it.each(['The tea one.', 'That one.', 'The second shelf.', 'Neither.', 'Both.', 'No.', 'Yes.'])(
    '[F04] "%s" names none of the items offered and adds nothing',
    async (utterance) => {
      expect(JSON.stringify(await answerTo(sent({ utterance })))).not.toContain('addDraft');
    },
  );

  it('[F04] "Filter coffee is not what I want." asks whether it is on the bill, as a negation does', async () => {
    expect(await answerTo(sent({ utterance: 'Filter coffee is not what I want.' }))).toEqual({
      kind: 'questions',
      questions: [{ ask: 'onBill', of: 'named', refs: ['s2'], number: 0 }],
    });
  });

  it.each([
    'Not the filter one.',
    "I don't want the filter coffee.",
    "Don't add the filter one.",
    'No filter coffee.',
  ])('[F04] "%s" turns the item down and adds nothing', async (utterance) => {
    expect(JSON.stringify(await answerTo(sent({ utterance })))).not.toContain('addDraft');
  });

  const POINTING = [
    'Remove it.',
    'Remove that one.',
    'Make it two.',
    'Add that one.',
    'I want that one.',
    'How much is it?',
    'How many are there?',
    'Is there a discount on it?',
    'Ask the cashier about it.',
    'That one.',
  ];
  const OFFERS: readonly (readonly [string, Said])[] = [
    ['two items of the store', { utterance: '' }],
    ['one item of the store', { utterance: '', offered: [FILTER] }],
    [
      'an item of the bill and one of the store',
      { utterance: '', onBill: [INSTANT, RICE], inStore: [FILTER, TEA] },
    ],
  ];

  it.each(OFFERS)(
    '[F04] "it" and "that one" mean what they meant without the items of the store, when the question offered %s',
    async (_offer, said) => {
      for (const turns of [[], ['Add a coffee.', WHICH], ['How much is the rice?', WHICH]]) {
        for (const utterance of POINTING) {
          const asked = sent({ ...said, turns, utterance });
          const spokenOf: IntentContext = {
            ...asked,
            pendingClarification: {
              kind: 'whichItem',
              refs: (asked.pendingClarification?.refs ?? []).filter((ref) => !isStoreRef(ref)),
            },
          };
          const about = `"${utterance}" after "${turns.join(' ')}"`;
          expect(await answerTo(asked), about).toEqual(await answerTo(spokenOf));
        }
      }
    },
  );

  it('[F04] "Remove it." asks which item when the only item offered is one of the store', async () => {
    const asked = sent({ utterance: 'Remove it.', turns: [], offered: [FILTER] });
    expect(await answerTo(asked)).toEqual({ kind: 'clarify', change: 'item' });
  });
});

describe('fake intent provider: a caller who is done', () => {
  const LABELS = ['Rice 5 kg', 'Tea 250 g'];
  const answerTo = async (utterance: string): Promise<unknown> => {
    const proposal = await setup().fake.propose(context(utterance, LABELS), live());
    return proposal.ok ? proposal.intent : proposal;
  };

  it.each([
    "I'm done.",
    'I’m finished, thank you.',
    'im done',
    'Okay, I am all done now.',
    'We are finished.',
    "That's all.",
    'No, that will be all for today, thanks.',
    'That is all from my side, thank you.',
    'Nothing else.',
    'I have nothing else to ask.',
    'No, I have no other questions.',
    'You can end the call now.',
    'Thank you, goodbye.',
    'Bye bye!',
  ])('[F04] "%s" is a finish', async (utterance) => {
    expect(await answerTo(utterance)).toEqual({ kind: 'finish' });
  });

  it.each([
    'I want to pay now.',
    "I'm done, I want to pay.",
    'That is all, I want to pay now.',
    'I am finished, can I pay by card',
  ])('[F04] "%s" is no finish, and calls the cashier about paying', async (utterance) => {
    expect(await answerTo(utterance)).toEqual({ kind: 'topicDraft', topic: 'payment' });
  });

  it.each([
    'Are you finished scanning the rice?',
    'are you finished scanning the rice',
    'Are you done?',
    'I am done?',
    'Is that all?',
    "I'm not done.",
    "I'm done with the tea.",
    'That is all the rice.',
    'Nothing.',
    'No.',
    "I'm done धन्यवाद",
  ])('[F04] "%s" is no finish', async (utterance) => {
    expect(await answerTo(utterance)).toEqual({ kind: 'unsupported' });
  });

  it.each([
    ["I'm done with the tea, remove it.", { kind: 'removeDraft', ref: 'r2' }],
    ["I'm done, what is the total", { kind: 'query', field: 'total' }],
    ['Nothing else, just help me', { kind: 'help' }],
    ['That is all, repeat that', { kind: 'repeat' }],
    // "More" with no count is asked about, as before.
    ['No, I have no more questions.', { kind: 'clarify' }],
  ])('[F04] another rule comes first: "%s"', async (utterance, intent) => {
    expect(await answerTo(utterance)).toEqual(intent);
  });

  it('[F04] over the scripted sentences, only those that mean it are a finish', async () => {
    const finishes: string[] = [];
    for (const { id, utterance } of utterances.utterances) {
      const answer = await answerTo(utterance);
      if ((answer as { kind?: unknown }).kind === 'finish') finishes.push(id);
    }
    expect(finishes).toEqual([
      'finish-im-done',
      'finish-all-from-my-side',
      'finish-nothing-else',
      'finish-end-the-call',
    ]);
  });
});

describe('fake intent provider: which item a question about discounts is about', () => {
  const LABELS = ['Rice 5 kg', 'Tea 250 g', 'Instant coffee 200 g', 'Filter coffee 500 g'];
  const ALL = { kind: 'query', field: 'discount' };
  const TEA = { ...ALL, ref: 'r2' };

  /** The question after the tea was asked about and answered. */
  const afterTea = (utterance: string): IntentContext => ({
    ...context(utterance, LABELS),
    recentTurns: [
      { speaker: 'caller', text: text('How much is the tea?') },
      { speaker: 'service', text: text('The line price of tea is one hundred rupees.') },
    ],
  });

  const answerTo = async (asked: IntentContext): Promise<unknown> => {
    const proposal = await setup().fake.propose(asked, live());
    return proposal.ok ? proposal.intent : proposal;
  };

  it.each([
    'Are there any discounts?',
    'any offers',
    'Do I have any deals',
    'Tell me all the discounts on my bill.',
    'Which items have a discount?',
    'Are there any items that have a discount?',
    'Is there anything that has an offer?',
    'Are there any discounts this week?',
    'Any offers for this week?',
    'Are there discounts on this bill?',
    'Does this store have offers?',
    'Is that all the discounts?',
    'Are those all the offers?',
    'What are those offers?',
    'What is that one offer?',
    'Is there a discount on any of these items?',
    'Which one has a discount?',
    'After that, are there any discounts?',
    'Thanks for that, any discounts?',
    'What about that, any discounts?',
    'what about that are there any discounts',
    'Is there a discount on any of them?',
    'Is there a discount on any of these?',
    'Are any of them on offer?',
    'Is there a discount on all of them?',
    'Is there a discount on each of these?',
    'Is there a discount on one of those?',
    'Tell me the discounts, all of them.',
    'Are there discounts on those?',
    'any deals on these today',
    'Do they have a discount?',
    'Does my bill have any discounts on it?',
    'Is everything on offer, or is there a discount on it?',
    'How much is it with the discounts?',
    'Is it possible to get a discount?',
    'Is it true there are offers?',
    'Are there any offers, and is it too late?',
    'Is that on top of the discount?',
    'How much of that is discount?',
    'Is it still on offer?',
  ])('[F04] after an item, "%s" is about every discount', async (utterance) => {
    expect(await answerTo(afterTea(utterance))).toEqual(ALL);
  });

  it.each([
    'Is there a discount on it?',
    'does it have an offer',
    'What is its discount?',
    'Is there a discount on that?',
    'Any offers on that one?',
    'any discount for this one please',
    'Is there an offer on this item?',
    'Any discount on the same one?',
    'Any discount on that?',
    'Is there a discount on that one?',
    'Is there a discount on it today, please?',
    'Can I get a deal with it?',
    'Does it have an offer?',
    'Does that have a discount?',
    'Does this one come with an offer?',
    'Has it got an offer?',
    'Is it on offer?',
    'Is this on offer?',
    'Is that item on sale, or is there an offer?',
    'Is it reduced, or is there a discount?',
  ])('[F04] after an item, "%s" is about that item', async (utterance) => {
    expect(await answerTo(afterTea(utterance))).toEqual(TEA);
  });

  it('[F04] an item named in the question wins over the earlier item, even with a word that points back', async () => {
    const rice = { ...ALL, ref: 'r1' };
    expect(await answerTo(afterTea('Is there a discount on the rice?'))).toEqual(rice);
    expect(await answerTo(afterTea('Does it have an offer, the rice?'))).toEqual(rice);
  });

  it('[F04] a label word that fits several items is about every discount, never the earlier item', async () => {
    expect(await answerTo(afterTea('Is there a discount on the coffee?'))).toEqual(ALL);
    expect(await answerTo(afterTea('The coffee, is there a discount on it?'))).toEqual(ALL);
  });

  it('[F04] a pending question about one item counts only when the question points back', async () => {
    const pending = (utterance: string): IntentContext => ({
      ...afterTea(utterance),
      pendingClarification: { kind: 'whichItem', refs: ['r1'] },
    });
    expect(await answerTo(pending('Are there any discounts?'))).toEqual(ALL);
    expect(await answerTo(pending('Is there a discount on it?'))).toEqual({ ...ALL, ref: 'r1' });
  });

  it('[F04] with nothing said before, it is about every discount, even when it points back', async () => {
    expect(await answerTo(context('Are there any discounts?', LABELS))).toEqual(ALL);
    expect(await answerTo(context('Is there a discount on it?', LABELS))).toEqual(ALL);
  });

  it.each([
    ['how much', { kind: 'query', field: 'linePrice', ref: 'r2' }],
    ['how much is each', { kind: 'query', field: 'unitPrice', ref: 'r2' }],
    ['how many', { kind: 'query', field: 'quantity', ref: 'r2' }],
    ['what is the total', { kind: 'query', field: 'total' }],
    ['remove', { kind: 'removeDraft', ref: 'r2' }],
  ])(
    '[F04] other rules need no word that points back: after an item, "%s" is answered as before',
    async (utterance, intent) => {
      expect(await answerTo(afterTea(utterance))).toEqual(intent);
    },
  );
});

describe('fake intent provider: the words of the demo path', () => {
  /** The bill of the demo: instant coffee, rice, bread and tea, labelled as the call labels them. */
  const DEMO_BILL = basket.sampleLines.map(({ sku }) => {
    const item = basket.catalog.find((candidate) => candidate.sku === sku);
    if (item === undefined) throw new Error('expected a catalog item');
    return `${item.name} ${item.size}`;
  });
  const BOTH_COFFEES = [...DEMO_BILL, 'Filter coffee 200 g'];
  const COFFEE = 'r1';
  const RICE = 'r2';
  const TEA = 'r4';
  const AFTER_TEA = ['How much is the tea?'];
  const CLARIFY = { kind: 'clarify' };
  /** A request to the cashier that lacks a single item. */
  const WHICH_ITEM = { kind: 'clarify', change: 'item' };
  const ALL_DISCOUNTS = { kind: 'query', field: 'discount' };
  const quantityOf = (ref: string) => ({ kind: 'query', field: 'quantity', ref });
  const linePriceOf = (ref: string) => ({ kind: 'query', field: 'linePrice', ref });
  const review = (ref: string, subject: 'price' | 'discount') => ({
    kind: 'reviewDraft',
    ref,
    subject,
  });

  const answerTo = async (
    utterance: string,
    labels: readonly string[] = DEMO_BILL,
    earlier: readonly string[] = [],
  ): Promise<unknown> => {
    const asked: IntentContext = {
      ...context(utterance, labels),
      recentTurns: earlier.map((turn) => ({ speaker: 'caller', text: text(turn) })),
    };
    const proposal = await setup().fake.propose(asked, live());
    return proposal.ok ? proposal.intent : proposal;
  };

  it('[F04] the demo bill is instant coffee, rice, bread and tea', () => {
    expect(DEMO_BILL).toEqual(['Instant coffee 200 g', 'Rice 5 kg', 'Bread 400 g', 'Tea 250 g']);
  });

  it.each([
    ['How many coffees?', quantityOf(COFFEE)],
    ['How many teas are there?', quantityOf(TEA)],
    ['how much are the coffees', linePriceOf(COFFEE)],
    ['Remove the coffees.', { kind: 'removeDraft', ref: COFFEE }],
    ['Is there a discount on the coffees?', { ...ALL_DISCOUNTS, ref: COFFEE }],
  ])('[F04] a label word said in the plural names the item: "%s"', async (utterance, intent) => {
    expect(await answerTo(utterance)).toEqual(intent);
  });

  it('[F04] a plural that fits two items asks which one, and is never the item said earlier', async () => {
    for (const [utterance, answer] of [
      ['How many coffees?', CLARIFY],
      ['How much are the coffees?', CLARIFY],
      ['Remove the coffees.', WHICH_ITEM],
    ] as const) {
      expect(await answerTo(utterance, BOTH_COFFEES, AFTER_TEA), utterance).toEqual(answer);
    }
    expect(await answerTo('How many filter coffees?', BOTH_COFFEES)).toEqual(quantityOf('r5'));
  });

  it('[F04] only an added "s" makes a plural: "loaves" does not name a loaf', async () => {
    expect(await answerTo('How many loaves?', ['Loaf 400 g', 'Tea 250 g'])).toEqual(CLARIFY);
  });

  it('[F04] after "How many coffees?", "Ask them to make it one." is about the coffee', async () => {
    expect(await answerTo('Ask them to make it one.', DEMO_BILL, ['How many coffees?'])).toEqual({
      kind: 'quantityDraft',
      ref: COFFEE,
      absoluteQuantity: 1,
    });
  });

  it.each([
    ['Ask them to check the rice discount.', review(RICE, 'discount')],
    ['Ask them to check the price of the tea.', review(TEA, 'price')],
    ['Check my rice offer, please.', review(RICE, 'discount')],
    ['Please check the discount on the rice.', review(RICE, 'discount')],
    ['Okay, tell the cashier to review the tea cost.', review(TEA, 'price')],
    ['Could you ask them to check the price of the coffees', review(COFFEE, 'price')],
  ])('[F04] a statement that asks for a check is a review: "%s"', async (utterance, intent) => {
    expect(await answerTo(utterance)).toEqual(intent);
  });

  it.each([
    ['did they check the rice discount?', { ...ALL_DISCOUNTS, ref: RICE }],
    ['Did they check the rice discount', { ...ALL_DISCOUNTS, ref: RICE }],
    ['Can they check the rice discount?', { ...ALL_DISCOUNTS, ref: RICE }],
    ['Check the rice discount?', { ...ALL_DISCOUNTS, ref: RICE }],
    ['Did they check the price of the tea?', linePriceOf(TEA)],
  ])('[F04] a question about a check stays a question: "%s"', async (utterance, intent) => {
    expect(await answerTo(utterance)).toEqual(intent);
  });

  it.each([
    ['Tell me the rice discount.', { ...ALL_DISCOUNTS, ref: RICE }],
    ['They checked the rice discount.', { ...ALL_DISCOUNTS, ref: RICE }],
    ["Don't check the rice discount.", { ...ALL_DISCOUNTS, ref: RICE }],
    ['Check if the rice has a discount.', { ...ALL_DISCOUNTS, ref: RICE }],
    ['I want to check the rice discount.', { ...ALL_DISCOUNTS, ref: RICE }],
    ['I want the rice discount reviewed.', { ...ALL_DISCOUNTS, ref: RICE }],
    ['Can I check the price of the tea', linePriceOf(TEA)],
    ['Check the price on the tea.', linePriceOf(TEA)],
    ['Check the rice.', { kind: 'unsupported' }],
  ])('[F04] any other statement about an item is no review: "%s"', async (utterance, intent) => {
    expect(await answerTo(utterance)).toEqual(intent);
  });

  it('[F04] a removal and a check in one sentence are two requests, in the order said', async () => {
    expect(await answerTo('Remove the bread and check the rice discount.')).toEqual({
      kind: 'several',
      questions: [],
      requests: [{ kind: 'removeDraft', ref: 'r3' }, review(RICE, 'discount')],
    });
  });

  it.each([
    ['Check the discount for me.', ALL_DISCOUNTS, ALL_DISCOUNTS],
    ['Can you check the discount for me', ALL_DISCOUNTS, ALL_DISCOUNTS],
    ['Check the offer for today.', ALL_DISCOUNTS, ALL_DISCOUNTS],
    ['Check the discount on both.', ALL_DISCOUNTS, ALL_DISCOUNTS],
    ['Check the discounts.', ALL_DISCOUNTS, ALL_DISCOUNTS],
    ['Check the   discount', ALL_DISCOUNTS, ALL_DISCOUNTS],
    ['Check the total discount.', ALL_DISCOUNTS, ALL_DISCOUNTS],
    ['Check the discount on my bill.', ALL_DISCOUNTS, ALL_DISCOUNTS],
    ['Ask them to check the discount.', ALL_DISCOUNTS, ALL_DISCOUNTS],
    ['Ask them to check the chocolate discount.', ALL_DISCOUNTS, ALL_DISCOUNTS],
    ['Ask them to check its discount.', ALL_DISCOUNTS, { ...ALL_DISCOUNTS, ref: TEA }],
    ['Check the unit price.', CLARIFY, { kind: 'query', field: 'unitPrice', ref: TEA }],
    ['Check the price of each.', CLARIFY, { kind: 'query', field: 'unitPrice', ref: TEA }],
    ['Check the price for me.', CLARIFY, linePriceOf(TEA)],
    ['Check the final price.', CLARIFY, linePriceOf(TEA)],
    ['Ask them to check the price.', CLARIFY, linePriceOf(TEA)],
  ])(
    '[F04] a check that names no item of the bill is answered as a question, alone and after the tea: "%s"',
    async (utterance, alone, afterTea) => {
      expect(await answerTo(utterance)).toEqual(alone);
      expect(await answerTo(utterance, DEMO_BILL, AFTER_TEA)).toEqual(afterTea);
    },
  );

  it.each([
    'Ask them to check the coffee discount.',
    'Ask them to check the price of the coffees.',
    'Ask them to check the discount on the coffee.',
  ])('[F04] a check of an item that could be two asks which one: "%s"', async (utterance) => {
    expect(await answerTo(utterance, BOTH_COFFEES, AFTER_TEA)).toEqual(WHICH_ITEM);
  });
});

describe('fake intent provider: the words of the demo path through the resolver', () => {
  checkEveryHarness();

  it('[F04] "How many coffees?" is the question about the quantity of instant coffee', async () => {
    const h = harness();
    expect(await h.say('How many coffees?')).toEqual({
      kind: 'query',
      question: { field: 'quantity', lineId: h.lineOf('COF-I') },
    });
  });

  it('[F04] then "Ask them to make it one." is a change of instant coffee to one', async () => {
    const h = harness();
    await h.say('How many coffees?');
    expect(await h.say('Ask them to make it one.')).toEqual({
      kind: 'change',
      change: { lineId: h.lineOf('COF-I'), proposal: { kind: 'setQuantity', quantity: 1 } },
    });
  });

  it.each([
    ['Ask them to check the rice discount.', 'RIC', 'discountReview'],
    ['Ask them to check the price of the tea.', 'TEA', 'priceReview'],
    ['Check my rice offer, please.', 'RIC', 'discountReview'],
    ['Please check the discount on the rice.', 'RIC', 'discountReview'],
    ['Okay, tell the cashier to review the tea cost.', 'TEA', 'priceReview'],
    ['Could you ask them to check the price of the coffees', 'COF-I', 'priceReview'],
  ])('[F04] "%s" is a change with a review of that line', async (utterance, sku, kind) => {
    const h = harness();
    expect(await h.say(utterance)).toEqual({
      kind: 'change',
      change: { lineId: h.lineOf(sku), proposal: { kind } },
    });
  });
});

describe('fake intent provider: logging', () => {
  it('[T15] writes one line per proposal with latency, outcome and intent kind only', async () => {
    const { fake, scheduler, capture } = setup();
    fake.script('help', { kind: 'intent', intent: { kind: 'help' }, delayMs: 1500 });
    fake.script('remove it', { kind: 'raw', value: { kind: 'removeDraft', ref: 'r7' } });
    const first = fake.propose(context('help'), live());
    await scheduler.advanceByAsync(1500);
    await first;
    await fake.propose(context('remove it'), live());

    const records = capture.records();
    expect(records).toHaveLength(2);
    expect(records.map((record) => Object.keys(record).sort())).toEqual([
      ['durationMs', 'intentKind', 'level', 'msg', 'outcome', 'time'],
      ['durationMs', 'intentKind', 'level', 'msg', 'outcome', 'time'],
    ]);
    expect(records[0]).toMatchObject({ durationMs: 1500, outcome: 'ok', intentKind: 'help' });
    expect(records[1]).toMatchObject({ durationMs: 0, outcome: 'invalid', intentKind: null });
    const written = capture.lines.join('');
    expect(written).not.toContain('remove it');
    expect(written).not.toContain('r7');
  });
});
