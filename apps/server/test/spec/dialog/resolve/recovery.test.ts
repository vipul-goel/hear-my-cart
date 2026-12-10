import type { IntentFailure } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  BOTH_COFFEES,
  aboutItem,
  createResolverHarness,
  expectKind,
  expectNothingDrafted,
  expectWhichItem,
  replyRaw,
  someRefNaming,
  watch,
  type ModelReply,
} from './resolver-harness.js';

/*
 * When the model fails, the call gives the recovery prompt with the keypad options and drafts
 * nothing: a reply slower than the configured timeout, a reply that is not a valid intent, a
 * failure, and a second clarification in a row on the same task. Time moves only on the fake
 * scheduler.
 */

describe('[T12] the recovery prompt', () => {
  it('[T12] [T15] a reply slower than the configured model timeout gives the recovery prompt; the late reply is discarded and nothing is drafted', async () => {
    const h = createResolverHarness();
    const timeoutMs = h.config.timing.modelTimeoutMs;
    h.model(
      'Remove the bread',
      aboutItem('bread', (ref) => ({ kind: 'removeDraft', ref }), { delayMs: timeoutMs + 1000 }),
    );
    h.model(
      'How many coffees?',
      aboutItem('coffee', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );

    const pending = h.begin('Remove the bread');
    const arrived = watch(pending);
    await h.scheduler.advanceByAsync(timeoutMs - 1);
    expect(arrived(), 'the resolution came before the model timeout').toBe(false);
    await h.scheduler.advanceByAsync(1);
    const resolution = await h.settle(pending);
    expectKind(resolution, 'recover');
    expect(resolution.reason).toBe('timeout');

    // The late reply's time passes: it is discarded, and the next question gets its own answer.
    await h.scheduler.advanceByAsync(2000);
    expect(h.draftsRequested()).toBe(0);
    const next = await h.say('How many coffees?');
    expectKind(next, 'query');
    expect(next.question).toEqual({ field: 'quantity', lineId: h.line('COF-I').lineId });
    expectNothingDrafted(h, next);
  });

  const MALFORMED: readonly (readonly [string, ModelReply])[] = [
    [
      'a valid kind with an unknown property',
      replyRaw((context) => ({
        kind: 'removeDraft',
        ref: someRefNaming(context, 'bread'),
        confirmed: true,
      })),
    ],
    [
      'an unknown kind',
      replyRaw((context) => ({ kind: 'approve', ref: someRefNaming(context, 'bread') })),
    ],
    ['free text', replyRaw(() => 'Sure, the bread is set to two.')],
    ['no value', replyRaw(() => null)],
    [
      'a quantity draft with no reference',
      replyRaw(() => ({ kind: 'quantityDraft', absoluteQuantity: 2 })),
    ],
    [
      'a quantity draft for 150',
      replyRaw((context) => ({
        kind: 'quantityDraft',
        ref: someRefNaming(context, 'bread'),
        absoluteQuantity: 150,
      })),
    ],
    [
      'a quantity draft for -1',
      replyRaw((context) => ({
        kind: 'quantityDraft',
        ref: someRefNaming(context, 'bread'),
        absoluteQuantity: -1,
      })),
    ],
    [
      'a quantity draft for 1.5',
      replyRaw((context) => ({
        kind: 'quantityDraft',
        ref: someRefNaming(context, 'bread'),
        absoluteQuantity: 1.5,
      })),
    ],
    [
      'a relative change of zero',
      replyRaw((context) => ({
        kind: 'relativeQuantityDraft',
        ref: someRefNaming(context, 'bread'),
        delta: 0,
      })),
    ],
  ];

  it.each(MALFORMED)(
    '[T12] [T15] malformed model output (%s) gives the recovery prompt, and nothing is drafted',
    async (_label, reply) => {
      const h = createResolverHarness();
      h.model('Make the bread two', reply);

      const resolution = await h.say('Make the bread two');
      expectKind(resolution, 'recover');
      expect(resolution.reason).toBe('invalid');
      expectNothingDrafted(h, resolution);
    },
  );

  const FAILURES: readonly IntentFailure[] = ['refused', 'unavailable'];

  it.each(FAILURES)(
    '[T12] [T15] a model failure (%s) gives the recovery prompt, and nothing is drafted',
    async (failure) => {
      const h = createResolverHarness();
      h.model('Make the bread two', () => ({ kind: 'failure', failure }));

      const resolution = await h.say('Make the bread two');
      expectKind(resolution, 'recover');
      expect(resolution.reason).toBe(failure);
      expectNothingDrafted(h, resolution);
    },
  );
});

describe('[T12] clarifications', () => {
  const removeCoffee = aboutItem('coffee', (ref) => ({ kind: 'removeDraft', ref }));

  it('[T12] [T15] a second clarification in a row on the same task gives the recovery prompt with the keypad menu', async () => {
    const h = createResolverHarness({ lines: BOTH_COFFEES });
    h.model('Remove coffee', removeCoffee);
    h.model('The coffee', removeCoffee);

    const first = await h.say('Remove coffee');
    expectWhichItem(first);
    expectNothingDrafted(h, first);

    const second = await h.say('The coffee');
    expectKind(second, 'recover');
    expect(second.reason).toBe('clarificationLimit');
    expectNothingDrafted(h, second);
  });

  it('[T12] [T15] after a reset, a clarification is the first on its task again', async () => {
    const h = createResolverHarness({ lines: BOTH_COFFEES });
    h.model('Remove coffee', removeCoffee);

    expectWhichItem(await h.say('Remove coffee'));
    h.resolver.reset();
    const again = await h.say('Remove coffee');
    expectWhichItem(again);
    expectNothingDrafted(h, again);
  });

  it('[T12] [T15] a turn invalidated before the reply arrives is abandoned and remembered nowhere, and nothing is drafted', async () => {
    const h = createResolverHarness({ lines: BOTH_COFFEES });
    h.model('Remove coffee', removeCoffee);
    h.model(
      'Take the coffee off',
      aboutItem('coffee', (ref) => ({ kind: 'removeDraft', ref }), { delayMs: 1000 }),
    );

    const controller = new AbortController();
    const pending = h.begin('Take the coffee off', controller.signal);
    await h.scheduler.advanceByAsync(500);
    controller.abort();
    // The reply's time passes too, so the turn may end as soon as it is invalidated or when the
    // reply comes back.
    await h.scheduler.advanceByAsync(1000);
    const abandoned = await h.settle(pending);
    expectKind(abandoned, 'abandoned');
    expect(h.draftsRequested()).toBe(0);

    // The abandoned turn's clarification is not counted: the next one is the first.
    const next = await h.say('Remove coffee');
    expectWhichItem(next);
    expectNothingDrafted(h, next);
  });
});
