import type { IntentProposal } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger, type AppLogger } from '../../logging/index.js';
import type { IntentContext, RedactedText } from '../types.js';
import { meetsKindRequirements, runProposal, validateIntent } from './index.js';

const text = (value: string): RedactedText => value as RedactedText;

const context: IntentContext = {
  utterance: text('anything'),
  candidates: [
    { ref: 'r1', label: text('Rice 5 kg') },
    { ref: 'r2', label: text('Tea 250 g') },
  ],
  recentTurns: [],
  pendingClarification: { kind: 'whichItem', refs: ['r1', 'r2'] },
};

const ok = (intent: unknown): IntentProposal => ({ ok: true, intent }) as IntentProposal;
const invalid: IntentProposal = { ok: false, failure: 'invalid' };

describe('reply validation', () => {
  const accepted: readonly unknown[] = [
    { kind: 'query', field: 'quantity', ref: 'r1' },
    { kind: 'query', field: 'unitPrice', ref: 'r2' },
    { kind: 'query', field: 'discount' },
    { kind: 'query', field: 'discount', ref: 'r1' },
    { kind: 'query', field: 'total' },
    { kind: 'query', field: 'repeats' },
    { kind: 'query', field: 'changes' },
    { kind: 'query', field: 'status' },
    { kind: 'watch', ref: 'r1' },
    { kind: 'alerts', repeats: true },
    { kind: 'alerts', discounts: false },
    { kind: 'alerts' },
    { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 0 },
    { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 99 },
    { kind: 'relativeQuantityDraft', ref: 'r2', delta: -1 },
    { kind: 'removeDraft', ref: 'r2' },
    { kind: 'reviewDraft', ref: 'r1', subject: 'price' },
    { kind: 'help' },
    { kind: 'repeat' },
    { kind: 'stopWatch' },
    { kind: 'finish' },
    { kind: 'clarify' },
    { kind: 'nonsense' },
    { kind: 'unsupported' },
  ];

  it.each(accepted)('[F04] accepts %j', (intent) => {
    expect(validateIntent(intent, context)).toEqual(ok(intent));
  });

  const rejected: readonly (readonly [string, unknown])[] = [
    ['an unknown property', { kind: 'help', reason: 'none' }],
    ['a quantity of 100', { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 100 }],
    ['a change above the range', { kind: 'relativeQuantityDraft', ref: 'r1', delta: 100 }],
    ['a zero change', { kind: 'relativeQuantityDraft', ref: 'r1', delta: 0 }],
    ['a fractional change', { kind: 'relativeQuantityDraft', ref: 'r1', delta: 0.5 }],
    ['an empty reference', { kind: 'watch', ref: '' }],
    ['a quantity query with no item', { kind: 'query', field: 'quantity' }],
    ['a size query with no item', { kind: 'query', field: 'size' }],
    ['a line price query with no item', { kind: 'query', field: 'linePrice' }],
    ['a total query naming an item', { kind: 'query', field: 'total', ref: 'r1' }],
    ['alerts with a setting that is not a yes or no', { kind: 'alerts', repeats: 'on' }],
    ['an invented reference', { kind: 'removeDraft', ref: 'r3' }],
    ['an invented reference on a discount query', { kind: 'query', field: 'discount', ref: 'r9' }],
    ['a line key in place of a reference', { kind: 'watch', ref: 'line-tea' }],
  ];

  it.each(rejected)('[T12] rejects %s as invalid', (_label, value) => {
    expect(validateIntent(value, context)).toEqual(invalid);
  });

  it('[T15] rejects a value whose properties cannot be read, without throwing', () => {
    const hostile = {
      get kind(): string {
        throw new Error('no');
      },
    };
    expect(validateIntent(hostile, context)).toEqual(invalid);
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(validateIntent(proxy, context)).toEqual(invalid);
  });

  it('[F04] returns a copy, not the reply object itself', () => {
    const reply = { kind: 'watch', ref: 'r1' };
    const result = validateIntent(reply, context);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.intent).toEqual(reply);
    expect(result.intent).not.toBe(reply);
  });

  const withStore: IntentContext = {
    ...context,
    storeItems: [
      { ref: 's1', label: text('Bread 400 g') },
      { ref: 's2', label: text('Filter coffee 200 g') },
    ],
  };
  const question = (changes: Record<string, unknown> = {}): Record<string, unknown> => ({
    ask: 'line',
    of: 'named',
    refs: [],
    number: 0,
    ...changes,
  });
  const questions = (...list: unknown[]): unknown => ({ kind: 'questions', questions: list });
  const several = (list: unknown[], requests: unknown[]): unknown => ({
    kind: 'several',
    questions: list,
    requests,
  });
  const removal = { kind: 'removeDraft', ref: 'r1' };

  const acceptedWithStore: readonly unknown[] = [
    questions(question({ of: 'all' })),
    questions(question({ refs: ['r1', 's2'] }), question({ ask: 'total', of: 'all' })),
    questions(question({ ask: 'onBill' })),
    questions(question({ ask: 'totalIfQuantity', refs: ['r1'], number: 99 })),
    questions(question({ ask: 'totalIfChange', refs: ['s1'], number: -99 })),
    questions(...Array.from({ length: 5 }, () => question({ of: 'store' }))),
    several([question({ refs: ['s1'] })], [removal]),
    several([], [removal, { kind: 'reviewDraft', ref: 'r2', subject: 'price' }]),
    several([question({ ask: 'total', of: 'all' })], [{ kind: 'clarify', change: 'item' }]),
    { kind: 'clarify', change: 'item' },
    { kind: 'clarify', change: 'count', ref: 'r1' },
    { kind: 'clarify', change: 'range', ref: 's1' },
    // An item of the store in a request or a watch is well formed: the caller refuses it.
    { kind: 'removeDraft', ref: 's1' },
    { kind: 'watch', ref: 's2' },
    // An addition and a topic may name an item of either list.
    { kind: 'addDraft', ref: 's1', quantity: 1 },
    { kind: 'addDraft', ref: 'r1', quantity: 99 },
    { kind: 'topicDraft', topic: 'bag' },
    { kind: 'topicDraft', topic: 'itemReplacement', ref: 'r2' },
    { kind: 'topicDraft', topic: 'itemQuestion', ref: 's2' },
    several([], [removal, { kind: 'addDraft', ref: 's2', quantity: 2 }]),
    several([question()], [{ kind: 'topicDraft', topic: 'itemQuestion', ref: 'r1' }]),
  ];

  it.each(acceptedWithStore)('[F02] accepts %j when both lists of items were sent', (intent) => {
    expect(validateIntent(intent, withStore)).toEqual(ok(intent));
  });

  const rejectedWithStore: readonly (readonly [string, unknown])[] = [
    ['a question about an item that was not sent', questions(question({ refs: ['r3'] }))],
    ['a question whose second item was not sent', questions(question({ refs: ['r1', 's3'] }))],
    [
      'a second question about an item that was not sent',
      questions(question({ refs: ['r1'] }), question({ refs: ['s9'] })),
    ],
    ['a question that names a line key', questions(question({ refs: ['line-tea'] }))],
    [
      'several tasks with a question about an item that was not sent',
      several([question({ refs: ['r7'] })], [removal]),
    ],
    [
      'several tasks with a request about an item that was not sent',
      several([question({ refs: ['r1'] })], [removal, { kind: 'removeDraft', ref: 'r7' }]),
    ],
    [
      'several tasks with a request that lacks its count for an item that was not sent',
      several([question()], [{ kind: 'clarify', change: 'count', ref: 's7' }]),
    ],
    [
      'a clarification about an item that was not sent',
      { kind: 'clarify', change: 'range', ref: 'r7' },
    ],
    ['a clarification that names an item it does not need', { kind: 'clarify', ref: 'r1' }],
    ['an addition of an item that was not sent', { kind: 'addDraft', ref: 's3', quantity: 1 }],
    [
      'a topic about an item that was not sent',
      { kind: 'topicDraft', topic: 'itemQuestion', ref: 'r3' },
    ],
    [
      'several tasks with an addition of an item that was not sent',
      several([], [removal, { kind: 'addDraft', ref: 's9', quantity: 1 }]),
    ],
    [
      'several tasks with a topic about an item that was not sent',
      several([question()], [{ kind: 'topicDraft', topic: 'itemReplacement', ref: 'r9' }]),
    ],
    ['an addition of none', { kind: 'addDraft', ref: 's1', quantity: 0 }],
    ['an addition above the range', { kind: 'addDraft', ref: 's1', quantity: 100 }],
    ['an item with a topic that takes none', { kind: 'topicDraft', topic: 'bag', ref: 'r1' }],
    ['no question at all', questions()],
    ['several tasks with no request', several([question(), question()], [])],
    ['one request called several tasks', several([], [removal])],
    ['a request that does not say what it lacks', several([question()], [{ kind: 'clarify' }])],
    ['an item with a scope that takes none', questions(question({ of: 'all', refs: ['r1'] }))],
    ['a total that names an item', questions(question({ ask: 'total', refs: ['r1'] }))],
    [
      'a quantity above the range in a question',
      questions(question({ ask: 'totalIfQuantity', refs: ['r1'], number: 100 })),
    ],
    [
      'no change in a question about one',
      questions(question({ ask: 'totalIfChange', refs: ['r1'], number: 0 })),
    ],
    [
      'a number in a question that takes none',
      questions(question({ ask: 'quantity', refs: ['r1'], number: 2 })),
    ],
    [
      'a quantity above the range among several tasks',
      several([question()], [{ kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 100 }]),
    ],
  ];

  it.each(rejectedWithStore)('[F02] rejects %s as invalid', (_label, value) => {
    expect(validateIntent(value, withStore)).toEqual(invalid);
  });

  it('[F02] an item of the store is unknown when the store’s items were not sent', () => {
    for (const intent of [
      questions(question({ refs: ['s1'] })),
      { kind: 'removeDraft', ref: 's1' },
      { kind: 'addDraft', ref: 's1', quantity: 1 },
      { kind: 'topicDraft', topic: 'itemQuestion', ref: 's1' },
    ]) {
      expect(validateIntent(intent, withStore)).toEqual(ok(intent));
      expect(validateIntent(intent, context)).toEqual(invalid);
    }
  });

  it('[F04] needs a reference on item queries and none on the total; alerts need no setting', () => {
    expect(meetsKindRequirements({ kind: 'alerts' })).toBe(true);
    expect(meetsKindRequirements({ kind: 'query', field: 'total', ref: 'r1' })).toBe(false);
    expect(meetsKindRequirements({ kind: 'query', field: 'quantity' })).toBe(false);
    expect(meetsKindRequirements({ kind: 'query', field: 'quantity', ref: 'r1' })).toBe(true);
  });
});

describe('proposal frame', () => {
  function frame(logger?: AppLogger) {
    const scheduler = createFakeScheduler(10_000);
    const capture = createLineCapture();
    return {
      scheduler,
      capture,
      deps: {
        clock: scheduler,
        scheduler,
        logger: logger ?? createLogger({ destination: capture.destination }),
        timeoutMs: 1000,
      },
    };
  }
  const live = (): AbortSignal => new AbortController().signal;

  it('[F08] an attempt that throws at once gives unavailable', async () => {
    const { deps, scheduler } = frame();
    await expect(
      runProposal(deps, live(), () => {
        throw new Error('broken');
      }),
    ).resolves.toEqual({ ok: false, failure: 'unavailable' });
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F08] an attempt that rejects gives unavailable', async () => {
    const { deps } = frame();
    await expect(
      runProposal(deps, live(), () => Promise.reject(new Error('broken'))),
    ).resolves.toEqual({
      ok: false,
      failure: 'unavailable',
    });
  });

  it('[T12] ignores an answer that arrives after the timeout', async () => {
    const { deps, scheduler, capture } = frame();
    let answer: (proposal: IntentProposal) => void = () => undefined;
    let attemptSignal: AbortSignal | undefined;
    const result = runProposal(deps, live(), (signal) => {
      attemptSignal = signal;
      return new Promise((resolve) => {
        answer = resolve;
      });
    });
    await scheduler.advanceByAsync(1000);
    answer({ ok: true, intent: { kind: 'help' } });
    await expect(result).resolves.toEqual({ ok: false, failure: 'timeout' });
    expect(attemptSignal?.aborted).toBe(true);
    expect(capture.records()).toHaveLength(1);
  });

  it('[F08] an abort after the answer changes nothing', async () => {
    const { deps } = frame();
    const controller = new AbortController();
    const result = await runProposal(deps, controller.signal, () =>
      Promise.resolve<IntentProposal>({ ok: true, intent: { kind: 'repeat' } }),
    );
    controller.abort();
    expect(result).toEqual({ ok: true, intent: { kind: 'repeat' } });
  });

  it('[F08] a scheduler that refuses the timer gives unavailable and starts no attempt', async () => {
    const { deps } = frame();
    let started = false;
    await expect(
      runProposal({ ...deps, timeoutMs: -1 }, live(), () => {
        started = true;
        return Promise.resolve<IntentProposal>({ ok: true, intent: { kind: 'help' } });
      }),
    ).resolves.toEqual({ ok: false, failure: 'unavailable' });
    expect(started).toBe(false);
  });

  it('[F08] a broken logger never turns a proposal into an exception', async () => {
    const broken = createLogger({
      destination: {
        write(): void {
          throw new Error('the log destination failed');
        },
      },
    });
    const { deps } = frame(broken);
    await expect(
      runProposal(deps, live(), () =>
        Promise.resolve<IntentProposal>({ ok: true, intent: { kind: 'help' } }),
      ),
    ).resolves.toEqual({ ok: true, intent: { kind: 'help' } });
  });

  const brokenClocks: readonly (readonly [string, () => () => number])[] = [
    [
      'throws on every reading',
      () => () => {
        throw new Error('the clock failed');
      },
    ],
    [
      'throws only when the run ends',
      () => {
        let readings = 0;
        return () => {
          readings += 1;
          if (readings > 1) throw new Error('the clock failed');
          return 0;
        };
      },
    ],
    ['gives no number', () => () => Number.NaN],
  ];

  it.each(brokenClocks)(
    '[F08] a clock that %s never makes a proposal throw or reject, and the latency is left out',
    async (_label, makeNow) => {
      const { deps, capture } = frame();
      const clock = { now: makeNow() };
      const answer: IntentProposal = { ok: true, intent: { kind: 'help' } };
      let result: Promise<IntentProposal> | undefined;
      expect(() => {
        result = runProposal({ ...deps, clock }, live(), () => Promise.resolve(answer));
      }).not.toThrow();
      await expect(result).resolves.toEqual(answer);
      const [record] = capture.records();
      expect(record).toMatchObject({ outcome: 'ok', intentKind: 'help' });
      expect(record).not.toHaveProperty('durationMs');
    },
  );

  it('[F08] a clock that throws still lets the timeout fire as timeout', async () => {
    const { deps, scheduler } = frame();
    const clock = {
      now: (): number => {
        throw new Error('the clock failed');
      },
    };
    const result = runProposal({ ...deps, clock }, live(), () => new Promise(() => undefined));
    await scheduler.advanceByAsync(1000);
    await expect(result).resolves.toEqual({ ok: false, failure: 'timeout' });
  });

  it('[T15] logs a latency of a second or more as a number', async () => {
    const { deps, scheduler, capture } = frame();
    const result = runProposal(deps, live(), () => new Promise<IntentProposal>(() => undefined));
    await scheduler.advanceByAsync(1000);
    await result;
    expect(capture.records()[0]).toMatchObject({
      durationMs: 1000,
      outcome: 'timeout',
      intentKind: null,
    });
  });
});
