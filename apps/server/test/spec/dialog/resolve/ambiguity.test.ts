import type { Intent, IntentProposal } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { IntentContext, IntentProvider } from '../../../../src/ai/index.js';
import type { FakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import { names } from '../queries/spoken.js';
import {
  BOTH_COFFEES,
  aboutItem,
  createResolverHarness,
  expectKind,
  expectNothingDrafted,
  expectOnlyItemsOnTheBill,
  expectWhichItem,
  isRemoval,
  outsideRef,
  replyRaw,
  replyWith,
  type ModelReply,
} from './resolver-harness.js';

/*
 * Ambiguous and missing targets, invented references, questions and two tasks in one utterance,
 * through the resolver with the fake facades and a scripted model. A would-be draft is a `change`
 * resolution; anything else drafts nothing. The logs of every test are searched for what the
 * caller said.
 */

describe('[T04] ambiguous and missing targets', () => {
  it('[T04] [T15] with both coffees on the bill, "remove coffee" asks which coffee and drafts nothing, and "the instant one" then proposes removing instant coffee', async () => {
    const h = createResolverHarness({ lines: BOTH_COFFEES });
    h.model(
      'Remove coffee',
      aboutItem('coffee', (ref) => ({ kind: 'removeDraft', ref })),
    );
    h.model(
      'The instant one',
      aboutItem('instant coffee', (ref) => ({ kind: 'removeDraft', ref })),
    );

    const asked = await h.say('Remove coffee');
    const items = expectWhichItem(asked);
    expect(items.map((item) => item.sku)).toEqual(expect.arrayContaining(['COF-I', 'COF-F']));
    expectOnlyItemsOnTheBill(h, items);
    expectNothingDrafted(h, asked);

    const answered = await h.say('The instant one');
    expectKind(answered, 'change');
    expect(answered.change.lineId).toBe(h.line('COF-I').lineId);
    expect(isRemoval(answered.change.proposal), JSON.stringify(answered.change.proposal)).toBe(
      true,
    );
    // The resolver only proposes: the draft is made when the change goes to its readback.
    expect(h.draftsRequested()).toBe(0);
  });

  it('[T04] [T15] on the sample basket a question about "coffee" is answered for instant coffee with no clarification, and filter coffee is not offered as a candidate', async () => {
    const h = createResolverHarness();
    h.model(
      'How many coffees?',
      aboutItem('coffee', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );

    const resolution = await h.say('How many coffees?');
    const offered = h.contexts.flatMap((context) => context.candidates.map((c) => c.label));
    expect(
      offered.filter((label) => names(label, 'filter coffee')),
      'candidates sent for a question about the bill that are not on the bill',
    ).toEqual([]);
    expectKind(resolution, 'query');
    expect(resolution.question).toEqual({ field: 'quantity', lineId: h.line('COF-I').lineId });
    expectNothingDrafted(h, resolution);
  });

  it('[T04] [T15] "remove it" with nothing in context asks which item and drafts nothing', async () => {
    const h = createResolverHarness();
    h.model('Remove it', replyWith({ kind: 'clarify' }));

    const resolution = await h.say('Remove it');
    expectOnlyItemsOnTheBill(h, expectWhichItem(resolution));
    expectNothingDrafted(h, resolution);
  });

  it('[T04] [T15] "how much is it?" with nothing in context asks which item, so no price is spoken', async () => {
    const h = createResolverHarness();
    h.model('How much is it?', replyWith({ kind: 'clarify' }));

    const resolution = await h.say('How much is it?');
    expectOnlyItemsOnTheBill(h, expectWhichItem(resolution));
    expectNothingDrafted(h, resolution);
  });

  const PRICE_WITH_NO_ITEM: readonly (readonly [string, unknown])[] = [
    ['a line price', { kind: 'query', field: 'linePrice' }],
    ['a unit price', { kind: 'query', field: 'unitPrice' }],
  ];

  it.each(PRICE_WITH_NO_ITEM)(
    '[T04] [T15] "how much is it?" with nothing in context speaks no price when the reply asks for %s of no item',
    async (_label, value) => {
      const h = createResolverHarness();
      h.model(
        'How much is it?',
        replyRaw(() => value),
      );

      const resolution = await h.say('How much is it?');
      expect(resolution.kind, JSON.stringify(resolution)).not.toBe('query');
      expectNothingDrafted(h, resolution);
    },
  );

  it('[F02] [T15] with both coffees on the bill, "what size is the coffee?" asks which coffee instead of guessing', async () => {
    const h = createResolverHarness({ lines: BOTH_COFFEES });
    h.model(
      'What size is the coffee?',
      aboutItem('coffee', (ref) => ({ kind: 'query', field: 'size', ref })),
    );

    const resolution = await h.say('What size is the coffee?');
    const items = expectWhichItem(resolution);
    expect(items.map((item) => item.sku)).toEqual(expect.arrayContaining(['COF-I', 'COF-F']));
    expectOnlyItemsOnTheBill(h, items);
    expectNothingDrafted(h, resolution);
  });
});

/** A provider that passes an intent as valid whatever it names: no validation stands in the way. */
function trustingProvider(build: (context: IntentContext) => Intent): IntentProvider {
  return {
    provider: 'fake',
    propose(context): Promise<IntentProposal> {
      return Promise.resolve({ ok: true, intent: build(context) });
    },
  };
}

describe('[T04] invented references', () => {
  it('[T04] [T15] a reply naming a reference outside the candidates is rejected with the recovery prompt, and nothing is drafted', async () => {
    const h = createResolverHarness();
    h.model(
      'Remove the tea',
      replyRaw((context) => ({ kind: 'removeDraft', ref: outsideRef(context) })),
    );

    const resolution = await h.say('Remove the tea');
    expectKind(resolution, 'recover');
    expect(resolution.reason).toBe('invalid');
    expectNothingDrafted(h, resolution);
  });

  const INVENTED: readonly (readonly [
    string,
    string,
    (context: IntentContext, facades: FakeFacades) => Intent,
  ])[] = [
    [
      'a removal naming the next reference after the candidates',
      'Remove the tea',
      (context) => ({ kind: 'removeDraft', ref: outsideRef(context) }),
    ],
    ['a removal naming r0', 'Remove the tea', () => ({ kind: 'removeDraft', ref: 'r0' })],
    [
      'a removal naming the line identifier itself',
      'Remove the tea',
      (_context, facades) => ({
        kind: 'removeDraft',
        ref: facades.register.line('TEA')?.lineId ?? 'r0',
      }),
    ],
    [
      'a quantity change naming a reference outside the candidates',
      'Make the tea two',
      (context) => ({ kind: 'quantityDraft', ref: outsideRef(context), absoluteQuantity: 2 }),
    ],
    [
      'a relative change naming a reference outside the candidates',
      'One more tea',
      (context) => ({ kind: 'relativeQuantityDraft', ref: outsideRef(context), delta: 1 }),
    ],
    [
      'a price review naming a reference outside the candidates',
      'Can they check the tea price',
      (context) => ({ kind: 'reviewDraft', ref: outsideRef(context), subject: 'price' }),
    ],
    [
      'a quantity question naming a reference outside the candidates',
      'How many teas',
      (context) => ({ kind: 'query', field: 'quantity', ref: outsideRef(context) }),
    ],
  ];

  it.each(INVENTED)(
    '[T04] [T15] a provider that passes an invented reference as valid (%s) still gets the recovery prompt and no change',
    async (_label, utterance, build) => {
      const h = createResolverHarness({
        intents: (facades) => trustingProvider((context) => build(context, facades)),
      });

      const resolution = await h.say(utterance);
      expectKind(resolution, 'recover');
      expectNothingDrafted(h, resolution);
    },
  );
});

describe('[T04] questions and two tasks', () => {
  const QUESTIONS: readonly (readonly [string, string])[] = [
    ['Why two?', 'coffee'],
    ['How much is the bread?', 'bread'],
    ['Is there a discount on the rice?', 'rice'],
  ];

  it.each(QUESTIONS)(
    '[T04] [T15] the question "%s" gets no change even when the reply proposes removing the %s',
    async (utterance, item) => {
      const h = createResolverHarness();
      h.model(
        utterance,
        aboutItem(item, (ref) => ({ kind: 'removeDraft', ref })),
      );

      const resolution = await h.say(utterance);
      expectNothingDrafted(h, resolution);
    },
  );

  const TWO_TASKS = 'Remove the bread and make the coffee one';
  const TWO_TASK_REPLIES: readonly (readonly [string, ModelReply])[] = [
    ['unsupported', replyWith({ kind: 'unsupported' })],
    ['a clarification', replyWith({ kind: 'clarify' })],
    ['a removal of the bread', aboutItem('bread', (ref) => ({ kind: 'removeDraft', ref }))],
    [
      'the coffee set to one',
      aboutItem('coffee', (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 })),
    ],
  ];

  it.each(TWO_TASK_REPLIES)(
    '[T04] [T15] two tasks in one utterance are refused as one thing at a time, and nothing is drafted (reply: %s)',
    async (_label, reply) => {
      const h = createResolverHarness();
      h.model(TWO_TASKS, reply);

      const resolution = await h.say(TWO_TASKS);
      expectKind(resolution, 'refuse');
      expect(resolution.reason).toBe('oneThingAtATime');
      expectNothingDrafted(h, resolution);
    },
  );
});
