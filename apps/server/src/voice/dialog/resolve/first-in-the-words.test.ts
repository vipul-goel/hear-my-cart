import type { IntentRequest, OpenQuestion } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { IntentContext } from '../../../ai/index.js';
import type { Resolution } from '../types.js';
import {
  askingAbout,
  checkEveryHarness,
  harness,
  ref,
  removal,
  reviewOf,
  whichItem,
  type Answer,
  type Harness,
} from './test-support.js';

/*
 * Two things that follow the caller's words and not the reply: which of several requests is taken up
 * first, and which item a question of the discounts is about. A reply may list its requests in any
 * order, and may ask for every discount when the words name one item.
 */

checkEveryHarness();

type Requesting = (context: IntentContext) => IntentRequest;
const toRemove =
  (label: string): Requesting =>
  (context) => ({ kind: 'removeDraft', ref: ref(context, label) });
const toSet =
  (label: string, absoluteQuantity: number): Requesting =>
  (context) => ({ kind: 'quantityDraft', ref: ref(context, label), absoluteQuantity });
const toReview =
  (label: string, subject: 'price' | 'discount'): Requesting =>
  (context) => ({ kind: 'reviewDraft', ref: ref(context, label), subject });
const several =
  (requests: readonly Requesting[]): Answer =>
  (context) => ({ kind: 'several', questions: [], requests: requests.map((one) => one(context)) });

/** A change of one line, with the other requests that are named as left. */
const change = (
  h: Harness,
  sku: string,
  proposal: Extract<Resolution, { kind: 'change' }>['change']['proposal'],
  left: readonly (readonly [string | null, string])[],
): unknown => ({
  kind: 'change',
  change: { lineId: h.lineOf(sku), proposal },
  beside: { questions: [], more: false, left: leftOf(h, left) },
});
const leftOf = (h: Harness, left: readonly (readonly [string | null, string])[]): unknown =>
  left.map(([what, sku]) => ({ what, item: h.item(sku) }));

/** Says the words with the requests in the order given and in the other one. */
async function inBothOrders(
  words: string,
  requests: readonly [Requesting, Requesting],
  check: (h: Harness, resolution: Resolution, order: string) => Promise<void> | void,
): Promise<void> {
  const [first, second] = requests;
  for (const [order, all] of [
    ['as said', [first, second]],
    ['the other way round', [second, first]],
  ] as const) {
    const h = harness({ answer: several(all) });
    await check(h, await h.say(words), `${words} (${order})`);
  }
}

describe('[T04] the first request in the words is taken up, whatever order the reply has', () => {
  it('[T04] "Remove the bread and make the coffee one." takes up the bread', async () => {
    await inBothOrders(
      'Remove the bread and make the coffee one.',
      [toRemove('Bread'), toSet('Instant coffee', 1)],
      (h, resolution, order) => {
        expect(resolution, order).toEqual(
          change(h, 'BRD', { kind: 'remove' }, [['quantity', 'COF-I']]),
        );
      },
    );
  });

  it('[T04] a first request that changes nothing is said to, and the second one is left', async () => {
    await inBothOrders(
      'Make the tea one and remove the bread.',
      [toSet('Tea', 1), toRemove('Bread')],
      (h, resolution, order) => {
        expect(resolution, order).toEqual({
          kind: 'refuse',
          reason: 'noChange',
          item: h.item('TEA'),
          beside: { questions: [], more: false, left: leftOf(h, [['remove', 'BRD']]) },
        });
      },
    );
  });

  it('[T04] "it" is the item of the request that was taken up', async () => {
    await inBothOrders(
      'Remove the bread and make the coffee one.',
      [toRemove('Bread'), toSet('Instant coffee', 1)],
      async (h, _resolution, order) => {
        h.answer(reviewOf('Bread', 'price'));
        expect(await h.say('Check its price.'), order).toEqual({
          kind: 'change',
          change: { lineId: h.lineOf('BRD'), proposal: { kind: 'priceReview' } },
        });
        h.answer(reviewOf('Instant coffee', 'price'));
        expect(await h.say('Check its price.'), order).toEqual(
          whichItem([h.item('BRD'), h.item('COF-I')]),
        );
      },
    );
  });

  it('[T04] a review before a removal, and a removal before a review', async () => {
    await inBothOrders(
      'Check the price of the tea and take the bread off.',
      [toReview('Tea', 'price'), toRemove('Bread')],
      (h, resolution, order) => {
        expect(resolution, order).toEqual(
          change(h, 'TEA', { kind: 'priceReview' }, [['remove', 'BRD']]),
        );
      },
    );
    await inBothOrders(
      'take the bread off and could they check the price of the tea',
      [toRemove('Bread'), toReview('Tea', 'price')],
      (h, resolution, order) => {
        expect(resolution, order).toEqual(change(h, 'BRD', { kind: 'remove' }, [['price', 'TEA']]));
      },
    );
  });

  it('[T04] two requests for one item', async () => {
    await inBothOrders(
      'Make the coffee one and check its price.',
      [toSet('Instant coffee', 1), toReview('Instant coffee', 'price')],
      (h, resolution, order) => {
        expect(resolution, order).toEqual(
          change(h, 'COF-I', { kind: 'setQuantity', quantity: 1 }, [['price', 'COF-I']]),
        );
      },
    );
  });

  it('[T04] an item stands where it is named, also when its verb is said of another or of both', async () => {
    for (const words of [
      'Remove the bread and the tea.',
      'The bread and the tea, take them off.',
      'bread and tea off please',
      'The bread is stale, take it off, and the tea too.',
      'The bread is stale and the tea is old, take them off.',
    ]) {
      await inBothOrders(words, [toRemove('Bread'), toRemove('Tea')], (h, resolution, order) => {
        expect(resolution, order).toEqual(
          change(h, 'BRD', { kind: 'remove' }, [['remove', 'TEA']]),
        );
      });
    }
  });

  it('[T04] an item that the words do not ask about keeps the place the reply gives it', async () => {
    const words = 'Do not remove the rice, remove the bread.';
    const h = harness({ answer: several([toRemove('Rice'), toRemove('Bread')]) });
    expect(await h.say(words)).toEqual({
      kind: 'refuse',
      reason: 'notARequest',
      item: h.item('RIC'),
      beside: { questions: [], more: false, left: leftOf(h, [['remove', 'BRD']]) },
    });
    const other = harness({ answer: several([toRemove('Bread'), toRemove('Rice')]) });
    expect(await other.say(words)).toEqual({
      kind: 'change',
      change: { lineId: other.lineOf('BRD'), proposal: { kind: 'remove' } },
    });
  });
});

describe('[T04] what one item is asked for is not asked of another', () => {
  it('[T04] a request for the item named second keeps out of the way of the first', async () => {
    const h = harness({ answer: removal('Bread') });
    expect(await h.say('Remove the bread and make the coffee one.')).toEqual(
      change(h, 'BRD', { kind: 'remove' }, [['quantity', 'COF-I']]),
    );
    h.answer(several([toRemove('Instant coffee'), toSet('Bread', 1)]));
    // The reply mixed the two up: neither comes out as a change.
    expect((await h.say('Remove the bread and make the coffee one.')).kind).not.toBe('change');
  });
});

it('[F02] of two items, the one named after the correction is asked about', async () => {
  const words = 'How many coffees, no, sorry, how many teas?';
  const h = harness({ answer: askingAbout('Tea', 'quantity') });
  expect(await h.say(words)).toEqual({
    kind: 'query',
    question: { field: 'quantity', lineId: h.lineOf('TEA') },
  });
});

/** A question of the discounts that names no item. */
const everyDiscount: Answer = () => ({ kind: 'query', field: 'discount' });
const openly =
  (ask: OpenQuestion['ask'], of: OpenQuestion['of']): Answer =>
  () => ({ kind: 'questions', questions: [{ ask, of, refs: [], number: 0 }] });
const EVERY_WAY: readonly Answer[] = [
  everyDiscount,
  openly('discount', 'all'),
  openly('discount', 'discounted'),
  openly('line', 'discounted'),
];

describe('[F02] a question of the discounts is about the item that the words name', () => {
  it.each([
    ['Is there anything off on the bread?', 'BRD'],
    ['any discount on the bread', 'BRD'],
    ['is the rice on offer today', 'RIC'],
    ['The tea, is there a discount on that?', 'TEA'],
  ])('[F02] "%s", when the reply asks for every discount', async (words, sku) => {
    for (const answer of EVERY_WAY) {
      const h = harness({ answer });
      expect(await h.say(words)).toEqual({
        kind: 'query',
        question: { field: 'discount', lineId: h.lineOf(sku) },
      });
    }
  });

  it('[F02] an offer that is not on the bill yet is asked about for the item named', async () => {
    const h = harness({ answer: openly('offer', 'offered') });
    expect(await h.say('Is there an offer on the bread that I did not get?')).toEqual({
      kind: 'questions',
      questions: [
        { ask: 'offer', of: 'named', items: [{ sku: 'BRD', variant: 'std' }], number: 0 },
      ],
      more: false,
    });
  });

  it.each([
    'What discounts did I get?',
    'Is there a discount on anything besides the bread?',
    'Do any others than the rice have an offer?',
    'Is there a discount on the bread or the rice?',
  ])('[F02] "%s" keeps the question of every discount', async (words) => {
    const h = harness({ answer: everyDiscount });
    expect(await h.say(words)).toEqual({ kind: 'query', question: { field: 'discount' } });
  });

  it('[F02] another question of every item stays one, whatever item the words name', async () => {
    const h = harness({ answer: openly('line', 'all') });
    expect(await h.say('Read me everything from the bread on.')).toMatchObject({
      kind: 'questions',
      questions: [{ ask: 'line', of: 'all' }],
    });
  });
});
