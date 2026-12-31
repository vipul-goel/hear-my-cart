import type { Sku } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { LeftRequest, ResolveRefusal } from '../../../../src/voice/dialog/types.js';
import {
  answersTo,
  besidePlainly,
  cameTo,
  changeOf,
  harnessWith,
  proposing,
  questionsOf,
  reply,
  sayAfresh,
  skuOf,
  wanted,
  type Asked,
  type BillName,
  type Effect,
  type ItemName,
  type Proposed,
} from './open-support.js';

/*
 * More than one task in a sentence. Every question is kept, in the order asked and three at most.
 * Of the requests the first alone is taken up, as if it had been said alone. The others are named,
 * also when the first is refused or needs a question back, and none of them is ever a change.
 */

type Left = readonly { readonly what: LeftRequest['what']; readonly item: ItemName }[];

/** What the first request comes to. */
type First =
  | { readonly change: Effect }
  | { readonly refused: ResolveRefusal }
  | { readonly asksWhich: readonly ItemName[] }
  | { readonly asksHowMany: ItemName };

interface SeveralTasks {
  readonly words: string;
  readonly asks?: readonly Asked[];
  readonly requests: readonly Proposed[];
  readonly bill?: BillName;
  readonly first: First;
  readonly left?: Left;
  readonly more?: boolean;
}

const remove = (item: ItemName): Proposed => ({ do: 'remove', items: [item] });
const setTo = (item: ItemName, number: number): Proposed => ({
  do: 'setQuantity',
  items: [item],
  number,
});
const check = (what: 'Price' | 'Discount', item: ItemName): Proposed => ({
  do: `check${what}`,
  items: [item],
});

const SEVERAL: readonly SeveralTasks[] = [
  {
    words: 'how much is the rice and also remove the bread',
    asks: [{ ask: 'linePrice', items: ['rice'] }],
    requests: [remove('bread')],
    first: { change: { item: 'bread', to: 0 } },
  },
  {
    words: 'please take out the tea and tell me what is my total',
    asks: [{ ask: 'total' }],
    requests: [remove('tea')],
    first: { change: { item: 'tea', to: 0 } },
  },
  {
    words: 'take the tea out and make the coffee one',
    requests: [remove('tea'), setTo('coffee', 1)],
    first: { change: { item: 'tea', to: 0 } },
    left: [{ what: 'quantity', item: 'coffee' }],
  },
  {
    words: 'coffee make it one and bread i do not want',
    requests: [setTo('coffee', 1), remove('bread')],
    first: { change: { item: 'coffee', to: 1 } },
    left: [{ what: 'remove', item: 'bread' }],
  },
  {
    words: 'remove the bread check the price of rice and put one more tea',
    requests: [
      remove('bread'),
      check('Price', 'rice'),
      { do: 'changeQuantity', items: ['tea'], number: 1 },
    ],
    first: { change: { item: 'bread', to: 0 } },
    left: [
      { what: 'price', item: 'rice' },
      { what: 'quantity', item: 'tea' },
    ],
  },
  {
    words: 'get the bread price checked and give me the rice offer',
    requests: [check('Price', 'bread'), check('Discount', 'rice')],
    first: { change: { item: 'bread', to: 'price' } },
    left: [{ what: 'discount', item: 'rice' }],
  },
  {
    words:
      'is there tea what is the costliest what is the total how many things is it and drop the bread',
    asks: [
      { ask: 'onBill', items: ['tea'] },
      { ask: 'dearest' },
      { ask: 'total' },
      { ask: 'itemCount' },
    ],
    requests: [remove('bread')],
    first: { change: { item: 'bread', to: 0 } },
    more: true,
  },
  {
    words: 'what size is the tea and then remove the rice and check the coffee price',
    asks: [{ ask: 'size', items: ['tea'] }],
    requests: [remove('rice'), check('Price', 'coffee')],
    first: { change: { item: 'rice', to: 0 } },
    left: [{ what: 'price', item: 'coffee' }],
  },
  {
    words: 'take out the filter coffee and also take off the bread',
    requests: [remove('filter'), remove('bread')],
    first: { refused: 'notOnBill' },
    left: [{ what: 'remove', item: 'bread' }],
  },
  {
    words: 'keep one box of tea and remove the bread',
    requests: [setTo('tea', 1), remove('bread')],
    first: { refused: 'noChange' },
    left: [{ what: 'remove', item: 'bread' }],
  },
  {
    words: 'put two hundred loaves of bread and take away the tea',
    requests: [setTo('bread', 200), remove('tea')],
    first: { refused: 'quantityOutOfRange' },
    left: [{ what: 'remove', item: 'tea' }],
  },
  {
    words: 'i want less coffee and remove the tea',
    requests: [{ do: 'changeQuantity', items: ['coffee'], number: 0 }, remove('tea')],
    first: { asksHowMany: 'coffee' },
    left: [{ what: 'remove', item: 'tea' }],
  },
  {
    words: 'cancel the coffee and get the tea price checked',
    bill: 'bothCoffees',
    requests: [{ do: 'remove', items: ['coffee', 'filter'] }, check('Price', 'tea')],
    first: { asksWhich: ['coffee', 'filter'] },
    left: [{ what: 'price', item: 'tea' }],
  },
];

describe('[T04] several tasks in one sentence', () => {
  it.each(SEVERAL.map((entry) => [entry.words, entry] as const))(
    '[F04] "%s": the first request alone, every question, and the others named',
    async (words, { asks = [], requests, bill = 'sample', first, left = [], more = false }) => {
      const harness = harnessWith(bill);
      const resolution = await sayAfresh(harness, words, reply(asks, requests));

      expect.soft(besidePlainly(resolution), cameTo(harness, resolution)).toEqual({
        questions: wanted(asks.slice(0, 3)),
        more,
        left,
      });
      if ('change' in first) {
        expect(changeOf(harness, resolution), cameTo(harness, resolution)).toEqual(first.change);
      } else if ('refused' in first) {
        expect(resolution).toMatchObject({ kind: 'refuse', reason: first.refused });
      } else if ('asksHowMany' in first) {
        expect(resolution).toMatchObject({
          kind: 'clarify',
          question: { kind: 'howManyRemain', item: { sku: skuOf(first.asksHowMany) } },
        });
      } else {
        expect(resolution).toMatchObject({ kind: 'clarify', question: { kind: 'whichItem' } });
      }
      expect(harness.draftsRequested()).toBe(0);
    },
  );

  it('[F02] of five questions the first three are answered, in the order asked, and the call is told that there were more', async () => {
    const words =
      'how many items is it what is the total is there bread what is the cheapest and what size is the tea';
    const asks: readonly Asked[] = [
      { ask: 'itemCount' },
      { ask: 'total' },
      { ask: 'onBill', items: ['bread'] },
      { ask: 'cheapest' },
      { ask: 'size', items: ['tea'] },
    ];
    const harness = harnessWith('sample');
    const resolution = await sayAfresh(harness, words, reply(asks));
    expect(questionsOf(harness, resolution)).toEqual(wanted(asks.slice(0, 3)));
    expect(resolution).toMatchObject({ kind: 'questions', more: true });
    expect(answersTo(harness, resolution).open).not.toBe('');
  });

  it('[F02] three questions are all answered, with no word of more', async () => {
    const asks: readonly Asked[] = [
      { ask: 'total' },
      { ask: 'unitPrice', items: ['bread'] },
      { ask: 'offer', of: 'offered' },
    ];
    const harness = harnessWith('sample');
    const words = 'what is the total what is the bread rate and what offers are there for me';
    const resolution = await sayAfresh(harness, words, reply(asks));
    expect(questionsOf(harness, resolution)).toEqual(wanted(asks));
    expect(resolution).toMatchObject({ kind: 'questions', more: false });
  });

  /** The words name a second item to change, and the reply holds the first request alone. */
  it.each([
    ['remove the bread and the tea', remove('bread'), 'tea'],
    ['i do not want the rice and also not the bread', remove('rice'), 'bread'],
    ['make the coffee one and the tea two', setTo('coffee', 1), 'tea'],
    ['check the price of tea and of rice please', check('Price', 'tea'), 'rice'],
  ] satisfies [string, Proposed, ItemName][])(
    '[T04] "%s" does not lose its second item when the reply holds one request',
    async (words, only, second) => {
      const harness = harnessWith('sample');
      const resolution = await sayAfresh(harness, words, proposing(only));
      const named: (Sku | undefined)[] =
        resolution.kind === 'clarify' && resolution.question.kind === 'whichItem'
          ? resolution.question.items.map(({ sku }) => sku)
          : besidePlainly(resolution).left.map(({ item }) =>
              item === null ? undefined : skuOf(item),
            );
      expect(named, cameTo(harness, resolution)).toContain(skuOf(second));
    },
  );
});
