import type { Intent, IntentRequest, OpenQuestion } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { IntentContext } from '../../../ai/index.js';
import { SAMPLE_LINES } from '../../../../../../tests/support/fake-facade/index.js';
import {
  RESOLVE_REFUSALS,
  type LeftRequest,
  type Resolution,
  type ResolveRefusal,
} from '../types.js';
import {
  BOTH_COFFEES,
  CLARIFY,
  COFFEE_AT_THREE,
  UNUSABLE,
  askingAbout,
  changeBy,
  checkEveryHarness,
  harness,
  howMany,
  lastSent,
  removal,
  reviewOf,
  setTo,
  whichItem,
  type Answer,
  type Harness,
} from './test-support.js';

/*
 * Questions of every kind, several tasks in one sentence, and what the model is sent for them. A
 * sentence with several tasks takes up its first request alone, answers its questions and names the
 * other requests: it never gives a second change, a second question back or a second refusal.
 */

checkEveryHarness();

/** The reference of an item by its label, on the bill or among the store's other items. */
function anyRef(context: IntentContext, label: string): string {
  const all = [...context.candidates, ...(context.storeItems ?? [])];
  const found = all.find((entry) => entry.label.startsWith(label));
  if (found === undefined) throw new Error('expected that item');
  return found.ref;
}

/** A question about named items, or about none that the application knows. */
const ofNamed =
  (ask: OpenQuestion['ask'], labels: readonly string[], number = 0) =>
  (context: IntentContext): OpenQuestion => ({
    ask,
    of: 'named',
    refs: labels.map((label) => anyRef(context, label)),
    number,
  });
/** A question about the bill, or about the items of a scope. */
const ofAll =
  (ask: OpenQuestion['ask'], of: OpenQuestion['of'] = 'all') =>
  (): OpenQuestion => ({ ask, of, refs: [], number: 0 });

type Asking = (context: IntentContext) => OpenQuestion;
type Requesting = (context: IntentContext) => IntentRequest;

const asking =
  (...all: readonly Asking[]): Answer =>
  (context) => ({ kind: 'questions', questions: all.map((one) => one(context)) });
const severalOf =
  (questions: readonly Asking[], ...requests: readonly Requesting[]): Answer =>
  (context) => ({
    kind: 'several',
    questions: questions.map((one) => one(context)),
    requests: requests.map((one) => one(context)),
  });

const toRemove =
  (label: string): Requesting =>
  (context) => ({ kind: 'removeDraft', ref: anyRef(context, label) });
const toSet =
  (label: string, absoluteQuantity: number): Requesting =>
  (context) => ({ kind: 'quantityDraft', ref: anyRef(context, label), absoluteQuantity });
const toReview =
  (label: string, subject: 'price' | 'discount'): Requesting =>
  (context) => ({ kind: 'reviewDraft', ref: anyRef(context, label), subject });

const key = (sku: string) => ({ sku, variant: 'std' });
/** One question as the answer reads it. */
const about = (ask: string, skus: readonly string[], number = 0) => ({
  ask,
  of: 'named',
  items: skus.map(key),
  number,
});
const overall = (ask: string, of = 'all') => ({ ask, of, items: [], number: 0 });
const questions = (all: readonly unknown[], more = false) => ({
  kind: 'questions',
  questions: all,
  more,
});

describe('[F02] one question', () => {
  it('[F02] a question that one fact of a line on the bill answers stays that question, however it is replied', async () => {
    for (const [words, answer] of [
      ['How much is the tea?', askingAbout('Tea', 'linePrice')],
      ['How much is the tea?', asking(ofNamed('linePrice', ['Tea']))],
      ['And the tea, how much?', asking(ofNamed('linePrice', []))],
    ] as const) {
      const h = harness({ answer });
      expect(await h.say(words), words).toEqual({
        kind: 'query',
        question: { field: 'linePrice', lineId: h.lineOf('TEA') },
      });
    }
  });

  it('[F02] everything else is an open question, with its items, its number and its scope as asked', async () => {
    for (const [words, question, expected] of [
      ['Is the tea on the bill?', ofNamed('onBill', ['Tea']), about('onBill', ['TEA'])],
      [
        'What do the rice and the bread cost together?',
        ofNamed('sum', ['Rice', 'Bread']),
        about('sum', ['RIC', 'BRD']),
      ],
      [
        'What would it cost without the bread?',
        ofNamed('totalIfRemoved', ['Bread']),
        about('totalIfRemoved', ['BRD']),
      ],
      [
        'What if I had three coffees?',
        ofNamed('totalIfQuantity', ['Instant coffee'], 3),
        about('totalIfQuantity', ['COF-I'], 3),
      ],
      [
        'What if I took one coffee off?',
        ofNamed('totalIfChange', ['Instant coffee'], -1),
        about('totalIfChange', ['COF-I'], -1),
      ],
      ['How many items do I have?', ofAll('itemCount'), overall('itemCount')],
      ['What is the dearest thing?', ofAll('dearest'), overall('dearest')],
      ['What has a discount?', ofAll('line', 'discounted'), overall('line', 'discounted')],
      ['What else do you sell?', ofAll('line', 'store'), overall('line', 'store')],
      ['How much did I save?', ofAll('discountsTotal'), overall('discountsTotal')],
      ['What is the total?', ofAll('total'), overall('total')],
      ['Is the bread fresh?', ofNamed('noData', ['Bread']), about('noData', ['BRD'])],
    ] as const) {
      const h = harness({ answer: asking(question) });
      expect(await h.say(words), words).toEqual(questions([expected]));
    }
  });

  it('[F02] an item that is not on the bill is asked about like any other, also as one fact', async () => {
    for (const answer of [
      asking(ofNamed('unitPrice', ['Filter coffee'])),
      asking(ofNamed('unitPrice', [])),
      // The reply names an item on the bill, and the words the filter coffee.
      askingAbout('Instant coffee', 'unitPrice'),
    ]) {
      const h = harness({ answer });
      expect(await h.say('How much is the filter coffee?')).toEqual(
        questions([about('unitPrice', ['COF-F'])]),
      );
    }
  });

  it('[F02] an item that nobody knows leaves the question without one', async () => {
    const h = harness({ answer: asking(ofNamed('onBill', [])) });
    expect(await h.say('Do I have a baguette?')).toEqual(questions([about('onBill', [])]));
    // It is not taken for the item spoken of before.
    h.answer(askingAbout('Tea', 'linePrice'));
    await h.say('How much is the tea?');
    h.answer(asking(ofNamed('unitPrice', [])));
    expect(await h.say('How much is a baguette?')).toEqual(questions([about('unitPrice', [])]));
  });

  it('[F02] words that name one item are answered about it, and not about the item of the reply', async () => {
    const h = harness({ answer: asking(ofNamed('onBill', ['Rice'])) });
    expect(await h.say('Is the bread on there?')).toEqual(questions([about('onBill', ['BRD'])]));
    h.answer(askingAbout('Rice', 'linePrice'));
    expect(await h.say('How much is the bread?')).toEqual({
      kind: 'query',
      question: { field: 'linePrice', lineId: h.lineOf('BRD') },
    });
  });

  it('[F02] "it" is what was asked about before, on the bill or off it; after two items the call asks which', async () => {
    const h = harness({ answer: asking(ofNamed('onBill', ['Filter coffee'])) });
    await h.say('Is there any filter coffee?');
    h.answer(asking(ofNamed('unitPrice', [])));
    expect(await h.say('How much is it?')).toEqual(questions([about('unitPrice', ['COF-F'])]));

    h.answer(asking(ofNamed('sum', ['Rice', 'Bread'])));
    await h.say('What do the rice and the bread cost together?');
    h.answer(asking(ofNamed('linePrice', [])));
    expect(await h.say('How much is it?')).toEqual(whichItem([h.item('RIC'), h.item('BRD')]));

    const first = harness({ answer: asking(ofNamed('linePrice', [])) });
    expect(await first.say('How much is it?')).toEqual(whichItem([]));
  });

  it('[F02] a word that fits two items on the bill is asked about', async () => {
    const h = harness({
      lines: BOTH_COFFEES,
      answer: asking(ofNamed('onBill', ['Instant coffee'])),
    });
    const question = await h.say('Is the coffee on the bill?');
    expect(question).toEqual(whichItem([h.item('COF-I'), h.item('COF-F')]));
    expect(h.resolver.asksAboutChange?.(question)).toBe(false);
  });
});

describe('[F04] the item of a question that the data cannot answer, which the call offers to ask about', () => {
  /** "How much is the tea?" is asked and answered first: the tea is then the item spoken of. */
  const TEA_BEFORE = true;
  const NOTHING_BEFORE = false;

  it.each<
    readonly [
      string,
      string,
      boolean,
      readonly string[],
      readonly string[],
      /** The items that "it" can mean afterwards. */
      readonly string[],
    ]
  >([
    [
      'the words name the item of the reply',
      'When does the tea expire?',
      NOTHING_BEFORE,
      ['Tea'],
      ['TEA'],
      ['TEA'],
    ],
    [
      'the words point at the item spoken of before, and the reply gives it',
      'When does this expire?',
      TEA_BEFORE,
      ['Tea'],
      ['TEA'],
      ['TEA'],
    ],
    [
      'the words point at the item spoken of before, and the reply gives none',
      'When does this expire?',
      TEA_BEFORE,
      [],
      [],
      ['TEA'],
    ],
    [
      'the words name another item than the reply',
      'Is the bread fresh?',
      NOTHING_BEFORE,
      ['Rice'],
      [],
      ['BRD'],
    ],
    [
      'the words name something that nobody knows',
      'When does the saffron expire?',
      NOTHING_BEFORE,
      ['Tea'],
      [],
      ['TEA'],
    ],
    [
      'the words point at something, and nothing was spoken of before',
      'Is it fresh?',
      NOTHING_BEFORE,
      ['Tea'],
      ['TEA'],
      [],
    ],
    [
      'the reply gives several items',
      'Are the bread and the tea fresh?',
      NOTHING_BEFORE,
      ['Bread', 'Tea'],
      [],
      ['BRD', 'TEA'],
    ],
    [
      'the words name several items, and the reply gives one of them',
      'Are the bread and the tea fresh?',
      NOTHING_BEFORE,
      ['Tea'],
      [],
      ['BRD', 'TEA'],
    ],
    [
      'the words point at the item spoken of before, and the reply gives another',
      'When does this expire?',
      TEA_BEFORE,
      ['Rice'],
      [],
      ['TEA'],
    ],
  ])('[F04] %s: "%s"', async (_title, words, teaBefore, replied, item, spokenOf) => {
    const h = harness();
    if (teaBefore) {
      h.answer(askingAbout('Tea', 'linePrice'));
      await h.say('How much is the tea?');
    }
    h.answer(asking(ofNamed('noData', replied)));
    expect(await h.say(words)).toEqual(questions([about('noData', item)]));

    // What the call remembers comes from the words, whatever item the offer is about.
    h.answer(asking(ofNamed('unitPrice', [])));
    const [only, ...others] = spokenOf;
    expect(await h.say('How much is it?')).toEqual(
      only !== undefined && others.length === 0
        ? { kind: 'query', question: { field: 'unitPrice', lineId: h.lineOf(only) } }
        : whichItem(spokenOf.map((sku) => h.item(sku))),
    );
  });

  it.each<readonly [string, string, string, readonly string[]]>([
    [
      'two items of the bill, the first replied',
      'Are the tea and the filter coffee fresh?',
      'Tea',
      [],
    ],
    [
      'two items of the bill, the second replied',
      'Are the tea and the filter coffee fresh?',
      'Filter coffee',
      [],
    ],
    ['a word that fits two items of the bill', 'Is the coffee fresh?', 'Instant coffee', []],
    ['the item that was replaced', 'Is the tea, no, sorry, the bread fresh?', 'Tea', []],
    ['the item that took its place', 'Is the tea, no, sorry, the bread fresh?', 'Bread', ['BRD']],
    ['the item that is denied', 'Is the bread fresh? I do not mean the tea.', 'Tea', []],
    ['the item beside it', 'Is the bread fresh? I do not mean the tea.', 'Bread', ['BRD']],
  ])(
    '[F04] with both coffees on the bill, %s: "%s", with %s',
    async (_title, words, label, item) => {
      const h = harness({ lines: BOTH_COFFEES, answer: asking(ofNamed('noData', [label])) });
      expect(await h.say(words)).toEqual(questions([about('noData', item)]));
    },
  );
});

describe('[F02] several questions', () => {
  const FIVE: readonly Asking[] = [
    ofNamed('linePrice', ['Tea']),
    ofNamed('unitPrice', ['Filter coffee']),
    ofAll('total'),
    ofNamed('size', ['Rice']),
    ofAll('discountsTotal'),
  ];
  const FIRST_THREE = [
    about('linePrice', ['TEA']),
    about('unitPrice', ['COF-F']),
    overall('total'),
  ];
  const WORDS =
    'How much is the tea, how much is the filter coffee, what is the total, how big is the rice and how much did I save?';

  it('[F02] up to three are answered in the order asked; of more, the first three, and it says there were more', async () => {
    for (const count of [2, 3, 4, 5]) {
      const h = harness({ answer: asking(...FIVE.slice(0, count)) });
      expect(await h.say(WORDS), String(count)).toEqual(
        questions(FIRST_THREE.slice(0, count), count > 3),
      );
    }
  });

  it('[F02] each question keeps its own items, known or not', async () => {
    const h = harness({ answer: asking(ofNamed('linePrice', ['Bread']), ofNamed('onBill', [])) });
    expect(await h.say('How much is the bread, and do I have a baguette?')).toEqual(
      questions([about('linePrice', ['BRD']), about('onBill', [])]),
    );
  });

  it('[F02] the same question about two items is one question about both', async () => {
    const h = harness({ answer: asking(ofNamed('linePrice', ['Rice', 'Bread'])) });
    expect(await h.say('How much are the rice and the bread?')).toEqual(
      questions([about('linePrice', ['RIC', 'BRD'])]),
    );
  });
});

describe('[F04] several tasks with a request among them', () => {
  /** What the resolution holds beside its first request. */
  const beside = (
    h: Harness,
    left: readonly (readonly [LeftRequest['what'], string | null])[],
    asked: readonly unknown[] = [],
    more = false,
  ) => ({
    questions: asked,
    more,
    left: left.map(([what, sku]) => ({ what, item: sku === null ? null : h.item(sku) })),
  });
  const removed = (h: Harness, sku: string) => ({
    kind: 'change',
    change: { lineId: h.lineOf(sku), proposal: { kind: 'remove' } },
  });

  it('[F04] of two, three and four requests the first is taken up as if it had been said alone, and the others are named in the order said', async () => {
    const requests = [
      ['Remove the bread', toRemove('Bread'), ['remove', 'BRD']],
      ['make the coffee one', toSet('Instant coffee', 1), ['quantity', 'COF-I']],
      ['check the rice discount', toReview('Rice', 'discount'), ['discount', 'RIC']],
      ['check the price of the tea', toReview('Tea', 'price'), ['price', 'TEA']],
    ] as const;
    for (const count of [2, 3, 4]) {
      const said = requests.slice(0, count);
      const words = `${said.map(([part]) => part).join(', and ')}.`;
      const h = harness({ answer: severalOf([], ...said.map(([, request]) => request)) });
      expect(await h.say(words), words).toEqual({
        ...removed(h, 'BRD'),
        beside: beside(
          h,
          said.slice(1).map(([, , left]) => left),
        ),
      });
      expect(h.sent).toHaveLength(1);
      // Nothing is kept of the others: "yes" takes up none of them.
      h.answer(removal('Tea'));
      expect((await h.say('Yes.')).kind, words).not.toBe('change');
    }
  });

  it('[F04] the questions of the sentence are answered beside the request, three at most', async () => {
    const h = harness({
      answer: severalOf(
        [ofNamed('linePrice', ['Tea']), ofNamed('unitPrice', ['Filter coffee'])],
        toRemove('Bread'),
      ),
    });
    expect(
      await h.say('How much is the tea and the filter coffee? And take the bread off.'),
    ).toEqual({
      ...removed(h, 'BRD'),
      beside: beside(h, [], [about('linePrice', ['TEA']), about('unitPrice', ['COF-F'])]),
    });

    const many = harness({
      answer: severalOf(
        [ofNamed('linePrice', ['Tea']), ofAll('total'), ofAll('itemCount'), ofAll('dearest')],
        toRemove('Bread'),
        toReview('Rice', 'discount'),
      ),
    });
    expect(
      await many.say(
        'Take the bread off and check the rice discount. How much is the tea, what is the total, how many items are there and what is the dearest?',
      ),
    ).toEqual({
      ...removed(many, 'BRD'),
      beside: beside(
        many,
        [['discount', 'RIC']],
        [about('linePrice', ['TEA']), overall('total'), overall('itemCount')],
        true,
      ),
    });
  });

  it('[F04] when the first request is refused, no other one takes its place', async () => {
    const h = harness();
    for (const [words, first, refusal] of [
      [
        'Remove the filter coffee and remove the bread.',
        toRemove('Filter coffee'),
        { reason: 'notOnBill', item: h.item('COF-F') },
      ],
      [
        'Make the tea one and remove the bread.',
        toSet('Tea', 1),
        { reason: 'noChange', item: h.item('TEA') },
      ],
      [
        "Don't remove the rice, remove the bread.",
        toRemove('Rice'),
        { reason: 'notARequest', item: h.item('RIC') },
      ],
      [
        'Make the tea eighty rupees and remove the bread.',
        toSet('Tea', 80),
        { reason: 'noOwnPrice', item: h.item('TEA') },
      ],
    ] as const) {
      h.answer(severalOf([ofAll('total')], first, toRemove('Bread')));
      expect(await h.say(words), words).toEqual({
        kind: 'refuse',
        ...refusal,
        beside: beside(h, [['remove', 'BRD']], [overall('total')]),
      });
    }
  });

  it('[F04] when the first request needs a question back, that is the only one; its answer completes the first request alone', async () => {
    const which = harness({
      lines: BOTH_COFFEES,
      answer: severalOf([], toRemove('Instant coffee'), toSet('Tea', 2)),
    });
    const question = await which.say('Remove the coffee and make the tea two.');
    expect(question).toEqual({
      ...whichItem([which.item('COF-I'), which.item('COF-F')]),
      beside: beside(which, [['quantity', 'TEA']]),
    });
    expect(which.resolver.asksAboutChange?.(question)).toBe(true);
    which.answer(severalOf([], toRemove('Filter coffee'), toSet('Tea', 2)));
    expect(await which.say('The filter one.')).toEqual(removed(which, 'COF-F'));

    const count = harness({
      answer: severalOf(
        [],
        (context) => ({ kind: 'clarify', change: 'count', ref: anyRef(context, 'Instant coffee') }),
        toRemove('Bread'),
      ),
    });
    const howManyRemain = await count.say('Take some of the coffee off and remove the bread.');
    expect(howManyRemain).toEqual({
      ...howMany(count.item('COF-I')),
      beside: beside(count, [['remove', 'BRD']]),
    });
    expect(count.resolver.asksAboutChange?.(howManyRemain)).toBe(true);
    count.answer(setTo('Instant coffee', 1));
    expect(await count.say('One.')).toEqual({
      kind: 'change',
      change: { lineId: count.lineOf('COF-I'), proposal: { kind: 'setQuantity', quantity: 1 } },
    });
  });

  it('[F04] a request among the others that names no item, or does not say what is asked, is named without it', async () => {
    const noItem: Requesting = () => ({ kind: 'clarify', change: 'item' });
    for (const [words, answer, left] of [
      [
        'Remove the bread and take one of the other things off.',
        severalOf([], toRemove('Bread'), noItem),
        [null, null],
      ],
      // The words say what the reply leaves open, as far as they do.
      [
        'Remove the bread and take the tea off.',
        severalOf([], toRemove('Bread'), noItem),
        ['remove', 'TEA'],
      ],
      [
        'Remove the bread and do something about the tea.',
        severalOf([], toRemove('Bread'), noItem),
        [null, 'TEA'],
      ],
      // The reply holds one request, and the words two.
      ['Remove the bread and do something about the tea.', removal('Bread'), [null, 'TEA']],
      ['Remove the bread and fix the tea.', removal('Bread'), [null, 'TEA']],
      ['Remove the bread and make the tea two.', removal('Bread'), ['quantity', 'TEA']],
      ['Remove the bread and check the price of the tea.', removal('Bread'), ['price', 'TEA']],
    ] as const) {
      const h = harness({ answer });
      expect(await h.say(words), words).toEqual({
        ...removed(h, 'BRD'),
        beside: beside(h, [left]),
      });
    }
  });

  it('[F04] a request that the words hold and a reply of several leaves out is named too, in the order said', async () => {
    const h = harness({ answer: severalOf([], toRemove('Bread'), toReview('Rice', 'price')) });
    expect(
      await h.say('Remove the bread, make the tea two, and check the price of the rice.'),
    ).toEqual({
      ...removed(h, 'BRD'),
      beside: beside(h, [
        ['quantity', 'TEA'],
        ['price', 'RIC'],
      ]),
    });
  });

  it('[F04] one request alone is never named as left, whatever the reply makes of it', async () => {
    for (const [words, answer] of [
      ['Remove the bread.', reviewOf('Bread', 'price')],
      ['Make the bread eighty rupees.', setTo('Bread', 80)],
      ['Check the price of the bread.', removal('Bread')],
      ['Remove the bread.', removal('Tea')],
      ['Take the coffees off, just leave one.', setTo('Instant coffee', 1)],
    ] as const) {
      const h = harness({ answer });
      expect(await h.say(words), words).not.toHaveProperty('beside');
    }
  });

  it('[F04] the first request is checked against its own part of the words', async () => {
    // The numbers of the two parts are not mixed up, and a wrong one is not drafted.
    const words = 'Make the coffee one and make the tea two.';
    for (const [first, expected] of [
      [toSet('Instant coffee', 1), 1],
      [toSet('Instant coffee', 2), null],
      [toRemove('Instant coffee'), null],
    ] as const) {
      const h = harness({
        lines: COFFEE_AT_THREE,
        answer: severalOf([], first, toSet('Tea', 2)),
      });
      expect(await h.say(words)).toEqual({
        ...(expected === null
          ? howMany(h.item('COF-I'))
          : {
              kind: 'change',
              change: {
                lineId: h.lineOf('COF-I'),
                proposal: { kind: 'setQuantity', quantity: expected },
              },
            }),
        beside: beside(h, [['quantity', 'TEA']]),
      });
    }
  });

  it('[F04] a first request that cannot be used at all leaves the recovery prompt, with the questions and the other requests of the sentence', async () => {
    // Each reply takes the removal of the bread for a check of its price.
    const wrong = toReview('Bread', 'price');
    for (const [words, answer, left, asked] of [
      [
        'Remove the bread, and what is the total?',
        severalOf([ofAll('total')], wrong),
        [],
        [overall('total')],
      ],
      [
        'Remove the bread and make the tea two.',
        severalOf([], wrong, toSet('Tea', 2)),
        [['quantity', 'TEA']],
        [],
      ],
      [
        'Remove the bread and make the tea two.',
        reviewOf('Bread', 'price'),
        [['quantity', 'TEA']],
        [],
      ],
      [
        'Remove the bread and remove the tea, and what is the total?',
        severalOf([ofAll('total')], wrong, toRemove('Tea')),
        [['remove', 'TEA']],
        [overall('total')],
      ],
    ] as const) {
      const h = harness({ answer });
      expect(await h.say(words), words).toEqual({ ...UNUSABLE, beside: beside(h, left, asked) });
      // The recovery prompt of the next sentence carries nothing of this one.
      h.answer(removal('Bread'));
      expect(await h.say('The bread.'), words).toEqual(UNUSABLE);
    }
  });

  it('[F04] an answer to a question back that asks something of its own is answered beside it', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: removal('Instant coffee') });
    await h.say('Remove the coffee.');
    h.answer(severalOf([ofAll('total')], toRemove('Filter coffee')));
    expect(await h.say('The filter one. And what is the total?')).toMatchObject({
      beside: beside(h, [], [overall('total')]),
    });
  });
});

describe('[F04] the reasons of a refusal and the questions back', () => {
  const RICE_ONLY = SAMPLE_LINES.filter((line) => line.sku === 'RIC');
  const cut = `Remove the bread. ${'I am still standing at the counter. '.repeat(12)}`;
  const REASONS: readonly (readonly [ResolveRefusal, string, Answer, string | null])[] = [
    ['unsupported', 'Tell me a joke.', () => ({ kind: 'unsupported' }), null],
    ['notOnBill', 'Remove the filter coffee.', removal('Instant coffee'), 'COF-F'],
    ['quantityOutOfRange', 'Add ninety-nine more teas.', changeBy('Tea', 99), 'TEA'],
    ['noChange', 'Make the tea one.', setTo('Tea', 1), 'TEA'],
    ['notAllHeard', cut, removal('Bread'), null],
    ['notARequest', 'Did they remove the bread?', removal('Bread'), 'BRD'],
    ['noOwnPrice', 'Make the bread eighty rupees.', setTo('Bread', 80), 'BRD'],
  ];

  it.each(REASONS)('[F04] "%s" is given for its own words', async (reason, words, answer, sku) => {
    const h = harness({ answer });
    expect(await h.say(words)).toEqual({
      kind: 'refuse',
      reason,
      item: sku === null ? null : h.item(sku),
    });
  });

  it('[F04] "declined" answers a question back, and "unavailable" stands for facts that cannot be given', async () => {
    const h = harness({ answer: () => CLARIFY });
    await h.say('Take some of the coffee off.');
    h.answer(removal('Instant coffee'));
    expect(await h.say('No, never mind.')).toEqual({
      kind: 'refuse',
      reason: 'declined',
      item: null,
    });
    h.facades.register.setAvailability('stale');
    h.answer(() => CLARIFY);
    expect(await h.say('Remove the bread.')).toEqual({
      kind: 'refuse',
      reason: 'unavailable',
      item: null,
    });
  });

  it('[F04] every reason there is, is given by one of these; two tasks in one sentence are no reason', async () => {
    const given = new Set<string>([
      ...REASONS.map(([reason]) => reason),
      'declined',
      'unavailable',
    ]);
    expect(RESOLVE_REFUSALS.filter((reason) => !given.has(reason))).toEqual([]);
    for (const words of [
      'Remove the bread and make the coffee one.',
      'Remove the bread, remove the tea, remove the rice.',
      'How much is the tea and take the bread off.',
      'Check the price and the discount of the bread.',
      'What is the total and how much is the rice?',
    ]) {
      for (const answer of [
        undefined,
        removal('Bread'),
        setTo('Instant coffee', 1),
        reviewOf('Bread', 'price'),
        askingAbout('Tea', 'linePrice'),
        (): Intent => CLARIFY,
        severalOf([ofAll('total')], toRemove('Bread'), toRemove('Tea')),
      ]) {
        const h = harness(answer === undefined ? {} : { answer });
        const resolution = await h.say(words);
        // Both requests are for items on the bill, and each says what it wants.
        if (resolution.kind === 'refuse') expect(resolution.reason, words).toBe('notARequest');
        expect(h.sent, words).toHaveLength(1);
      }
    }
  });

  it('[F04] "Which item ...?" offers none, one or several items, and "How many should remain?" one', async () => {
    const none = harness({ answer: () => ({ kind: 'clarify', change: 'item' }) });
    expect(await none.say('Remove it.')).toEqual(whichItem([]));

    const one = harness({ answer: () => ({ kind: 'clarify', change: 'item' }) });
    expect(await one.say('Remove the coffee.')).toEqual(whichItem([one.item('COF-I')]));

    const two = harness({ answer: removal('Tea') });
    expect(await two.say('Remove the bread.')).toEqual(
      whichItem([two.item('BRD'), two.item('TEA')]),
    );

    const count = harness({ lines: RICE_ONLY, answer: setTo('Rice', 2) });
    expect(await count.say('Change the rice.')).toEqual(howMany(count.item('RIC')));
  });

  it('[F04] a sentence that was understood gets a line of its own, and not the recovery prompt', async () => {
    const h = harness({ lines: COFFEE_AT_THREE });
    for (const [words, answer] of [
      ['Get the coffee down a bit, would you?', setTo('Instant coffee', 2)],
      ['They charged me for the bread twice, can that be fixed?', setTo('Bread', 1)],
      ["I'm not sure the bread was mine.", removal('Bread')],
      ['Could you do forty for the bread?', setTo('Bread', 40)],
      ['The filter coffee has to go.', removal('Instant coffee')],
    ] as const) {
      h.answer(answer);
      const { kind } = await h.say(words);
      expect(['clarify', 'refuse', 'change'], words).toContain(kind);
    }
  });
});

describe('[F07] facts that close between the question and the reply', () => {
  /** The bill is read for the question, and can no longer be read when the reply is checked. */
  async function afterClosing(words: string, answer: Answer): Promise<Resolution> {
    const h = harness({
      answer,
      duringRead: (read, facades) => {
        if (read === 2) facades.register.setAvailability('gap');
      },
    });
    const resolution = await h.say(words);
    expect(lastSent(h).candidates).toHaveLength(4);
    return resolution;
  }
  const UNAVAILABLE = { kind: 'refuse', reason: 'unavailable', item: null };

  it('[F07] no question, no request and no part of several is taken up', async () => {
    for (const [words, answer] of [
      ['What is the total?', asking(ofAll('total'))],
      ['How are things?', asking(ofAll('status'))],
      [
        'Remove it and what is the total?',
        severalOf([ofAll('total')], () => ({
          kind: 'clarify',
          change: 'item',
        })),
      ],
      ['Remove it.', (): Intent => ({ kind: 'clarify', change: 'item' })],
      ['How much is the tea?', asking(ofNamed('linePrice', ['Tea']))],
      ['Remove the bread.', removal('Bread')],
      ['Make the coffee one.', setTo('Instant coffee', 1)],
      ['Check the bread price.', reviewOf('Bread', 'price')],
      ['Remove the bread and the tea.', severalOf([], toRemove('Bread'), toRemove('Tea'))],
    ] as const) {
      expect(await afterClosing(words, answer), words).toEqual(UNAVAILABLE);
    }
    // A reference that was never sent makes the reply unusable, as it does with the bill open.
    expect(await afterClosing('Remove it.', () => ({ kind: 'removeDraft', ref: 'r9' }))).toEqual(
      UNUSABLE,
    );
  });

  it('[F07] help, and what else needs no fact, still goes ahead', async () => {
    expect(await afterClosing('Help.', () => ({ kind: 'help' }))).toEqual({ kind: 'help' });
    expect(await afterClosing('Stop watching.', () => ({ kind: 'stopWatch' }))).toEqual({
      kind: 'stopWatch',
    });
  });
});

describe('[F04] what the model is sent of the store', () => {
  const sentFor = async (
    words: string,
    options: Parameters<typeof harness>[0] = {},
  ): Promise<IntentContext> => {
    const h = harness({ answer: () => ({ kind: 'help' }), ...options });
    await h.say(words);
    return lastSent(h);
  };

  it('[F04] the items without a line on the bill, by label and reference alone', async () => {
    const context = await sentFor('What is the total?', {
      lines: SAMPLE_LINES.filter((line) => line.sku !== 'RIC'),
    });
    // The store has an offer for the rice and none for the filter coffee: nothing shows it.
    expect(context.storeItems).toEqual([
      { ref: 's1', label: 'Rice 5 kg' },
      { ref: 's2', label: 'Filter coffee 200 g' },
    ]);
    expect(context.candidates.map(({ label }) => label)).toEqual([
      'Instant coffee 200 g',
      'Bread 400 g',
      'Tea 250 g',
    ]);
    for (const entry of [...context.candidates, ...(context.storeItems ?? [])]) {
      expect(Object.keys(entry).sort()).toEqual(['label', 'ref']);
    }
    expect(JSON.stringify(context)).not.toMatch(/paise|price|offer|discount|quantity|rupee|₹/iu);
  });

  it('[F04] an item the words name, or that was spoken of, comes first; one that is scanned moves to the bill', async () => {
    const h = harness({
      lines: SAMPLE_LINES.filter((line) => line.sku !== 'RIC'),
      answer: asking(ofNamed('unitPrice', ['Filter coffee'])),
    });
    await h.say('How much is the filter coffee?');
    expect(lastSent(h).storeItems?.map(({ label }) => label)).toEqual([
      'Filter coffee 200 g',
      'Rice 5 kg',
    ]);
    await h.say('How much is it?');
    expect(lastSent(h).storeItems?.[0]).toEqual({ ref: 's1', label: 'Filter coffee 200 g' });

    h.facades.register.scan('COF-F');
    await h.say('How much is it?');
    expect(lastSent(h).storeItems).toEqual([{ ref: 's1', label: 'Rice 5 kg' }]);
    expect(lastSent(h).candidates.map(({ label }) => label)).toContain('Filter coffee 200 g');
  });

  it("[F04] nothing when the store's list could not be read, or no fact can be given", async () => {
    const unread = await sentFor('What is the total?', {
      seen: (view) => (view.available ? { ...view, store: null } : view),
    });
    expect(unread).not.toHaveProperty('storeItems');
    expect(unread.candidates).toHaveLength(4);

    const h = harness({ answer: () => ({ kind: 'help' }) });
    h.facades.register.setAvailability('gap');
    await h.say('Help.');
    expect(lastSent(h)).not.toHaveProperty('storeItems');
  });

  it('[F04] a request for an item of the store is refused as not on the bill, never moved to one on it', async () => {
    for (const request of [toRemove('Filter coffee'), toSet('Filter coffee', 1)]) {
      for (const words of ['Remove the filter coffee.', 'Make the filter coffee one.']) {
        const h = harness({ answer: request });
        expect(await h.say(words), words).toEqual({
          kind: 'refuse',
          reason: 'notOnBill',
          item: h.item('COF-F'),
        });
      }
    }
  });
});
