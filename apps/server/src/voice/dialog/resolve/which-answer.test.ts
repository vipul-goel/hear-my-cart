import type { Intent, IntentRequest } from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import { describe, expect, it } from 'vitest';

import type { IntentContext } from '../../../ai/types.js';
import type { Resolution } from '../types.js';
import { holdsBack } from './cashier.js';
import {
  CLARIFY,
  UNUSABLE,
  checkEveryHarness,
  harness,
  whichItem,
  type Answer,
  type Harness,
} from './test-support.js';

/*
 * The answer to the call's question which item of the store is to be added (docs/FEATURES.md, F04;
 * docs/TEST_PLAN.md, T04 and T06). After "Add a coffee." with no coffee on the bill the call asks
 * "Which coffee do you mean: instant coffee or filter coffee?". No answer to it is an addition by
 * its words alone, however plain it is: only a reply that itself holds the addition of that very
 * item leads to its readback, and that proposal is checked as every proposed addition is. A
 * quantity or a change of the item, a request about another item and a question back are no such
 * proposal. When the reply holds none, the caller is asked to say it again and the question stays
 * open, and the item is never said to be "not on the bill". A denial or a
 * putting-off is never an addition; another request in the same words goes first; and words for more
 * than one that give no number are never one unit. Each test scripts the reply, and whatever comes
 * out is a request to read back, never one that is sent.
 *
 * The bill has tea and bread. Both coffees are in the store's list, each a packet of two hundred
 * grams.
 */

checkEveryHarness();

const FILTER = { sku: 'COF-F', variant: STANDARD_VARIANT } as const;
const NO_COFFEE = [
  { sku: 'TEA', quantity: 1 },
  { sku: 'BRD', quantity: 1 },
];
const DECLINED = 'All right. Nothing was sent.';

/** The reference of an item by its label: a line on the bill, or an item of the store's list. */
function anyRef(context: IntentContext, label: string): string {
  const found = [...context.candidates, ...(context.storeItems ?? [])].find((candidate) =>
    candidate.label.toLowerCase().startsWith(label.toLowerCase()),
  );
  if (found === undefined) throw new Error('expected that item in the context');
  return found.ref;
}

const adding =
  (label: string, quantity: number): Answer =>
  (context) => ({ kind: 'addDraft', ref: anyRef(context, label), quantity });
const settingTo =
  (label: string, absoluteQuantity: number): Answer =>
  (context) => ({ kind: 'quantityDraft', ref: anyRef(context, label), absoluteQuantity });
const changingBy =
  (label: string, delta: number): Answer =>
  (context) => ({ kind: 'relativeQuantityDraft', ref: anyRef(context, label), delta });
const removing =
  (label: string): Answer =>
  (context) => ({ kind: 'removeDraft', ref: anyRef(context, label) });
const lacking =
  (change: 'item' | 'count' | 'range', label?: string): Answer =>
  (context) =>
    label === undefined
      ? { kind: 'clarify', change }
      : { kind: 'clarify', change, ref: anyRef(context, label) };
const asking =
  (ask: 'onBill' | 'unitPrice', label: string): Answer =>
  (context) => ({
    kind: 'questions',
    questions: [{ ask, of: 'named', refs: [anyRef(context, label)], number: 0 }],
  });
const topic =
  (name: 'bag' | 'talk' | 'itemNotInStore'): Answer =>
  () => ({ kind: 'topicDraft', topic: name });
const several =
  (...requests: readonly Answer[]): Answer =>
  (context: IntentContext) => ({
    kind: 'several',
    questions: [],
    requests: requests.map((one) => one(context) as IntentRequest),
  });
const plainly =
  (intent: Intent): Answer =>
  () =>
    intent;
const failing =
  (failure: 'timeout' | 'invalid'): Answer =>
  () => ({ kind: 'failure', failure });

/** A reply, with what it is in a test's name. Undefined: the built-in rules of the mock provider. */
type Reply = readonly [how: string, answer: Answer | undefined];

/** Replies that find no request in the words: the caller is asked to say it again. */
const NO_REQUEST_FOUND: readonly Reply[] = [
  ['asks for a clarification', plainly(CLARIFY)],
  ['lacks its item', lacking('item')],
  ['lacks the count of the filter coffee', lacking('count', 'Filter')],
  ['lacks a count', lacking('count')],
  ['cannot help with it', plainly({ kind: 'unsupported' })],
];

/** Every form of reply that does not propose the addition, a reply that is none among them. */
const NOTHING_TO_ADD: readonly Reply[] = [
  ...NO_REQUEST_FOUND,
  ['makes no sense of it', plainly({ kind: 'nonsense' })],
  ['does not come in time', failing('timeout')],
  ['cannot be used', failing('invalid')],
];

/** Every form of reply, those that propose the addition among them. */
const EVERY_REPLY: readonly Reply[] = [
  ...NOTHING_TO_ADD,
  ['asks whether it is on the bill', asking('onBill', 'Filter')],
  ['asks for its price', asking('unitPrice', 'Filter')],
  ['is a topic about an item that the store does not list', topic('itemNotInStore')],
  ['is a wish to talk to the cashier', topic('talk')],
  ['is several requests, none of them an addition', several(lacking('item'), removing('Tea'))],
  ['is the addition of one', adding('Filter', 1)],
  ['is the addition of two', adding('Filter', 2)],
  ['is the addition of one of the other coffee', adding('Instant', 1)],
  ['is the addition and a bag', several(adding('Filter', 1), topic('bag'))],
  ['is a bag and the addition', several(topic('bag'), adding('Filter', 1))],
  ['is a quantity of one', settingTo('Filter', 1)],
  ['is a change by one', changingBy('Filter', 1)],
  ['is what the built-in rules make of the words', undefined],
];

const addition = (quantity: number): Resolution => ({
  kind: 'cashier',
  asked: { kind: 'addition', item: FILTER, quantity },
});

/** Says it with this reply. */
function says(h: Harness, words: string, answer: Answer | undefined): Promise<Resolution> {
  h.answer(answer);
  return h.say(words);
}

/** The words that began the task, with no coffee on the bill: the call has asked which one. */
async function askedWhich(task = 'Add a coffee.'): Promise<Harness> {
  const h = harness({ lines: NO_COFFEE });
  const question = await says(h, task, lacking('item'));
  expect(question, task).toEqual(whichItem([h.item('COF-I'), h.item('COF-F')]));
  return h;
}

/** What the answer comes to after the question, with this reply. */
async function answered(words: string, answer: Answer | undefined): Promise<Resolution> {
  return says(await askedWhich(), words, answer);
}

/** Nothing that could be read back and sent comes of the resolution. */
function expectNoRequest(resolution: Resolution, about: string): void {
  expect(resolution.kind, about).not.toBe('cashier');
  expect(resolution.kind, about).not.toBe('change');
}

/** The resolution is no addition, though another request may be read back. */
function expectNoAddition(resolution: Resolution, about: string): void {
  expect(resolution, about).not.toMatchObject({ asked: { kind: 'addition' } });
  expect(resolution.kind, about).not.toBe('change');
}

/** The question is still open: a bare answer is read back when the reply proposes the addition. */
async function expectQuestionKept(h: Harness, about: string): Promise<void> {
  expect(await says(h, 'The filter one.', adding('Filter', 1)), about).toEqual(addition(1));
}

/** The question is over: a bare answer is no request, also when the reply proposes the addition. */
async function expectQuestionOver(h: Harness, about: string): Promise<void> {
  expectNoRequest(await says(h, 'The filter one.', adding('Filter', 1)), about);
}

/** What was left of a sentence, as the resolution names it. */
const leftOf = (resolution: Resolution): unknown =>
  'beside' in resolution ? (resolution.beside?.left ?? []) : [];

/** Answers that name the filter coffee and nothing else, with the number that they say. */
const PLAIN: readonly (readonly [words: string, quantity: number])[] = [
  ['The filter one.', 1],
  ['Filter.', 1],
  ['Filter coffee.', 1],
  ['The filter coffee, please.', 1],
  ['Um, the filter one.', 1],
  ['That filter kind.', 1],
  ['Oh, this filter type, thank you.', 1],
  ['One filter coffee.', 1],
  ['Ek filter coffee.', 1],
  ['A packet of filter coffee.', 1],
  ['The two hundred gram filter coffee.', 1],
  ['The two hundred gram filter one.', 1],
  ['Two filter coffees.', 2],
  ['2 filter coffees.', 2],
  ['Filter coffee, two of them.', 2],
  ['Two packets of filter coffee.', 2],
  ['Two of the filter one.', 2],
];

describe('[T06] no answer is the addition when the reply does not propose it', () => {
  it.each(PLAIN)(
    '[T06] "%s" adds nothing by itself: the caller is asked to say it again, and the question stays open',
    async (words) => {
      for (const [how, answer] of NOTHING_TO_ADD) {
        const h = await askedWhich();
        const resolution = await says(h, words, answer);
        expect(resolution.kind, how).toBe('recover');
        await expectQuestionKept(h, how);
      }
    },
  );

  it.each(NO_REQUEST_FOUND)(
    '[T06] a plain answer gets the recovery prompt of a reply that cannot be used, when the reply %s',
    async (_how, answer) => {
      for (const [words] of PLAIN) {
        expect(await answered(words, answer), words).toEqual(UNUSABLE);
      }
    },
  );

  const WITH_ANOTHER_WORD = [
    "I'll take the filter one.",
    'Give me the filter one.',
    'Take the filter coffee.',
    'I want the filter coffee.',
    'Yes, the filter one.',
    'Yeah, the filter coffee.',
    'Okay, the filter one.',
    'Okay filter.',
    'The filter one for me.',
    'The filter one, I think.',
    'But the filter coffee.',
  ];

  it.each(WITH_ANOTHER_WORD)(
    '[T06] "%s" adds nothing by itself either, and the question stays open',
    async (words) => {
      for (const [how, answer] of NO_REQUEST_FOUND) {
        const h = await askedWhich();
        expect(await says(h, words, answer), how).toEqual(UNUSABLE);
        await expectQuestionKept(h, how);
      }
    },
  );

  const OTHER_MARKS = [
    '-2 filter coffee.',
    '50% filter coffee.',
    'filter coffee #2',
    'filter coffee x2',
    'filter coffee (two)',
    '$2 filter coffee',
    'filter coffee 1/2',
    'The filter one?',
    'Filter coffee?',
    'Filter .5',
    'Filter of coffee.',
    'Two hundred grams of filter coffee.',
  ];

  it.each(OTHER_MARKS)(
    '[T06] "%s", written with other marks or with "of", adds nothing by itself',
    async (words) => {
      for (const [how, answer] of NOTHING_TO_ADD) {
        const resolution = await answered(words, answer);
        expect(resolution.kind, how).toBe('recover');
      }
    },
  );

  const NO_COUNT = [
    'Zero filter coffee.',
    'A hundred filter coffees.',
    'Two hundred filter coffees.',
    'Two three filter coffees.',
    'A dozen filter coffees.',
    'Half a filter coffee.',
    'Filter coffee, instant coffee.',
    'Filter or instant coffee.',
    'Coffee.',
    'A packet.',
    'The two hundred gram one.',
  ];

  it.each(NO_COUNT)(
    '[T06] "%s" gives no item or no number that an addition can have, and adds nothing',
    async (words) => {
      for (const [how, answer] of NOTHING_TO_ADD) {
        expectNoRequest(await answered(words, answer), how);
      }
    },
  );

  const WITH_A_SMALL_WORD = [
    'Not the filter coffee.',
    'Maybe the filter coffee.',
    'The filter coffee later.',
    'The filter coffee and.',
    'The filter coffee with.',
    'The filter coffee for me.',
    'Yes, the filter coffee.',
    'Okay, the filter coffee.',
    'No, the filter coffee.',
    'Of the filter coffee.',
    'Thank the filter coffee.',
    'A couple of filter coffees.',
  ];

  it.each(WITH_A_SMALL_WORD)(
    '[T06] "%s" adds nothing when the reply proposes no addition',
    async (words) => {
      for (const [how, answer] of NOTHING_TO_ADD) {
        expectNoRequest(await answered(words, answer), how);
      }
    },
  );

  /** Tasks of other forms than "Add a coffee." after which the call asks which coffee. */
  const TASKS = [
    'Add three coffees.',
    'Can I have a coffee?',
    'Add two more. Also a coffee.',
    'I want two of those. Also a coffee.',
    'Give me two of them, a coffee too.',
    'I need to think about the coffee.',
    'My son said add a coffee.',
    'Add a coffee if it is cheap.',
  ];

  it.each(TASKS)(
    '[T06] after "%s" no answer is the addition, with any number, when the reply proposes none',
    async (task) => {
      for (const words of [
        'The filter one.',
        'Filter coffee.',
        'Two filter coffees.',
        'Filter .5',
      ]) {
        for (const [how, answer] of NOTHING_TO_ADD) {
          const h = await askedWhich(task);
          const resolution = await says(h, words, answer);
          expect(resolution.kind, `${words} (${how})`).toBe('recover');
        }
      }
    },
  );

  it('[T06] a reply that cannot help is one that found no request: the recovery prompt, and no word of the bill', async () => {
    for (const words of ['The filter one.', 'Yes, the filter one.', 'Filter coffee and a bag.']) {
      const h = await askedWhich();
      const resolution = await says(h, words, plainly({ kind: 'unsupported' }));
      expect(resolution, words).toEqual(UNUSABLE);
      await expectQuestionKept(h, words);
    }
  });

  it('[T06] the answer sends nothing and drafts nothing: the resolver only reads', async () => {
    const h = await askedWhich();
    await says(h, 'The filter one.', plainly(CLARIFY));
    await says(h, 'The filter one.', adding('Filter', 1));
    expect(h.facades.calls).toEqual(h.ownCalls);
  });
});

describe('[T04] a reply that proposes the addition is read back, with the usual checks', () => {
  it.each(PLAIN)(
    '[T04] "%s" is the addition of %i when the reply proposes that number, and of no other',
    async (words, quantity) => {
      expect(await answered(words, adding('Filter', quantity))).toEqual(addition(quantity));
      expectNoRequest(await answered(words, adding('Filter', 4)), 'a count that nobody said');
      expectNoAddition(await answered(words, adding('Instant', quantity)), 'the other coffee');
    },
  );

  it.each([
    "I'll take the filter one.",
    'Give me the filter one.',
    'Yes, the filter one.',
    'Okay, the filter one.',
    'The filter one for me.',
  ])('[T04] "%s" is read back as the reply proposes it, with its count checked', async (words) => {
    expect(await answered(words, adding('Filter', 1))).toEqual(addition(1));
    expectNoRequest(await answered(words, adding('Filter', 4)), 'a count that nobody said');
  });

  it('[T04] the number of the task counts when the answer says none, and a proposal of another is refused', async () => {
    const inTask = await askedWhich('Add three coffees.');
    expect(await says(inTask, 'The filter one.', adding('Filter', 3))).toEqual(addition(3));
    const one = await askedWhich('Add three coffees.');
    expectNoRequest(await says(one, 'The filter one.', adding('Filter', 1)), 'one after three');
    const same = await askedWhich('Add three coffees.');
    expect(await says(same, 'Three filter coffees.', adding('Filter', 3))).toEqual(addition(3));
  });

  it('[T06] a number that points elsewhere is not the number of the coffee by the words alone, and one is not read back after it', async () => {
    for (const task of [
      'Add two more. Also a coffee.',
      'I want two of those. Also a coffee.',
      'Give me two of them, a coffee too.',
    ]) {
      const h = await askedWhich(task);
      expectNoRequest(await says(h, 'The filter one.', adding('Filter', 1)), task);
    }
  });

  it('[T06] "Filter .5" is not read back as one, and the size of the item is no count', async () => {
    expectNoRequest(await answered('Filter .5', adding('Filter', 1)), 'one');
    expectNoRequest(await answered('The two hundred gram filter one.', adding('Filter', 2)), 'two');
  });

  it('[T06] a number that no addition can have is refused with its limits only when the reply says that it is out of range', async () => {
    expect(await answered('Two hundred filter coffees.', plainly(CLARIFY))).toEqual(UNUSABLE);
    const h = await askedWhich();
    const refused = await says(h, 'Add two hundred filter coffees.', lacking('range'));
    expect(refused).toMatchObject({ kind: 'refuse', reason: 'quantityOutOfRange' });
  });
});

describe('[T06] only a reply that holds the addition of that very item makes an addition of the answer', () => {
  const BARE = ['The filter one.', 'Filter coffee.'];
  const WITH_A_VERB = [
    'I want the filter coffee.',
    'Add the filter one.',
    "I'll take the filter one.",
    'Give me two filter coffees.',
    'I need to think about the filter coffee.',
  ];
  const quantityOf = (words: string): number => (words.includes('two') ? 2 : 1);

  /** A scripted reply, with what it is in a test's name. */
  type Scripted = readonly [how: string, answer: Answer];

  const OF_THE_ITEM: readonly Scripted[] = [
    ['is a quantity of one of it', settingTo('Filter', 1)],
    ['is a quantity of two of it', settingTo('Filter', 2)],
    ['is one more of it', changingBy('Filter', 1)],
    ['is two more of it', changingBy('Filter', 2)],
  ];
  const OF_ANOTHER_ITEM: readonly Scripted[] = [
    ['is one more tea', changingBy('Tea', 1)],
    ['is a quantity of two teas', settingTo('Tea', 2)],
    ['is a removal of the tea', removing('Tea')],
    ['is the addition of the other coffee', adding('Instant', 1)],
  ];
  const BACK: readonly Scripted[] = [
    ['lacks an item', lacking('item')],
    ['lacks a count', lacking('count')],
    ['lacks the count of the filter coffee', lacking('count', 'Filter')],
  ];
  const aboutTheTotal: Answer = () => ({
    kind: 'questions',
    questions: [{ ask: 'total', of: 'all', refs: [], number: 0 }],
  });
  /** Each question back beside each of these in one reply. */
  const beside = (replies: readonly Scripted[]): readonly Scripted[] =>
    BACK.flatMap(([lacks, back]) =>
      replies.map(([how, answer]): Scripted => [`${lacks} and ${how}`, several(back, answer)]),
    );
  const WITH_THE_TOTAL: readonly Scripted[] = BACK.map(([lacks, back]): Scripted => [
    `${lacks}, beside a question about the total`,
    (context) => ({
      kind: 'several',
      questions: [{ ask: 'total', of: 'all', refs: [], number: 0 }],
      requests: [back(context) as IntentRequest],
    }),
  ]);
  /** No reply here holds the addition of the filter coffee. */
  const WITHOUT_THE_ADDITION: readonly Scripted[] = [
    ...OF_THE_ITEM,
    ...OF_ANOTHER_ITEM,
    ...beside([...OF_ANOTHER_ITEM, ['is a bag', topic('bag')]]),
    ...WITH_THE_TOTAL,
  ];

  it.each(WITHOUT_THE_ADDITION)(
    '[T06] no answer is the addition: the caller is asked to say it again and the question stays open, when the reply %s',
    async (how, answer) => {
      for (const words of [...BARE, ...WITH_A_VERB]) {
        const h = await askedWhich();
        const resolution = await says(h, words, answer);
        expect(resolution, `${words} (${how})`).toEqual(UNUSABLE);
        await expectQuestionKept(h, words);
      }
    },
  );

  it.each(NO_REQUEST_FOUND)(
    '[T06] an answer with a verb of its own is no addition either, when the reply %s',
    async (how, answer) => {
      for (const words of WITH_A_VERB) {
        const h = await askedWhich();
        expect(await says(h, words, answer), `${words} (${how})`).toEqual(UNUSABLE);
        await expectQuestionKept(h, words);
      }
    },
  );

  it.each([...BARE, ...WITH_A_VERB])(
    '[T04] "%s" is read back as the number said, when the reply holds the addition, alone or beside a question back',
    async (words) => {
      const quantity = quantityOf(words);
      const own = adding('Filter', quantity);
      for (const answer of [own, ...BACK.map(([, back]) => several(back, own))]) {
        const resolution = await answered(words, answer);
        expect(resolution, words).toEqual(addition(quantity));
        expect(leftOf(resolution), words).toEqual([]);
      }
    },
  );

  it('[T06] a question back beside the addition does not loosen its checks: another number is not read back', async () => {
    const wrong = several(lacking('item'), adding('Filter', 4));
    for (const words of [...BARE, ...WITH_A_VERB]) {
      expectNoRequest(await answered(words, wrong), words);
    }
  });

  const THE_TEA_TOO = [
    'I want the filter coffee and one more tea.',
    'Add the filter one and one more tea.',
    'I need to think about the filter coffee, and one more tea.',
  ];

  it.each(THE_TEA_TOO)(
    '[T04] "%s": the request about the tea goes first, and no addition of the coffee comes of it, when the reply holds one more tea',
    async (words) => {
      const more = changingBy('Tea', 1);
      for (const answer of [more, ...BACK.map(([, back]) => several(back, more))]) {
        const h = await askedWhich();
        const resolution = await says(h, words, answer);
        expect(resolution, words).toMatchObject({
          kind: 'change',
          change: { lineId: h.lineOf('TEA'), proposal: { kind: 'setQuantity', quantity: 2 } },
        });
      }
    },
  );

  it.each(THE_TEA_TOO)(
    '[T06] "%s" is no addition of the coffee, when the reply holds a quantity or a change of the coffee or a removal of the tea',
    async (words) => {
      const replies = [
        ...OF_THE_ITEM,
        ...beside([...OF_THE_ITEM, ['is a removal of the tea', removing('Tea')]]),
      ];
      for (const [how, answer] of replies) {
        const resolution = await answered(words, answer);
        expectNoAddition(resolution, how);
        expect(resolution.kind, how).not.toBe('cashier');
      }
    },
  );

  it('[T06] words that begin a task of their own beside the answer keep the question open, when the reply holds only a quantity of the coffee', async () => {
    const h = await askedWhich();
    const words = 'Add the filter one and one more tea.';
    expect(await says(h, words, settingTo('Filter', 1))).toEqual(UNUSABLE);
    await expectQuestionKept(h, words);
  });

  it('[T04] a request for a bag or a question about the total alone is taken up, and is no addition', async () => {
    for (const words of [...BARE, ...WITH_A_VERB]) {
      const bag = await answered(words, topic('bag'));
      expect(bag, words).toMatchObject({ kind: 'cashier', asked: { kind: 'topic' } });
      const asked = await answered(words, aboutTheTotal);
      expect(asked.kind, words).toBe('questions');
    }
  });

  it('[T04] with no question before them the same words are no addition by themselves either, and are one when the reply proposes it', async () => {
    for (const answer of [lacking('item'), settingTo('Filter', 1)]) {
      const h = harness({ lines: NO_COFFEE });
      expect(await says(h, 'I want the filter coffee.', answer)).toEqual(UNUSABLE);
    }
    const proposed = harness({ lines: NO_COFFEE });
    expect(await says(proposed, 'I want the filter coffee.', adding('Filter', 1))).toEqual(
      addition(1),
    );
  });
});

describe('[T06] an answer that denies the item or puts it off is no addition', () => {
  const DENIES = [
    'Filter coffee is not what I want.',
    'Filter coffee never.',
    'Filter coffee not.',
    'Filter coffee, none.',
    'Filter coffee, maybe later.',
    'Filter coffee later.',
    "I don't want the filter coffee.",
    'Not the filter one, thanks.',
    'Perhaps the filter coffee.',
  ];

  it.each(DENIES.flatMap((words) => EVERY_REPLY.map(([how, answer]) => ({ words, how, answer }))))(
    '[T06] "$words" adds nothing, when the reply $how',
    async ({ words, how, answer }) => {
      expectNoAddition(await answered(words, answer), how);
    },
  );

  it.each([
    ['not', 'Filter coffee not.'],
    ['never', 'Filter coffee never.'],
    ['maybe', 'The filter one, maybe.'],
    ['perhaps', 'The filter one, perhaps.'],
    ['later', 'Filter coffee later.'],
  ])(
    '[T06] "%s" in the answer: a reply that proposes the addition is declined, and the question is over',
    async (_word, words) => {
      for (const answer of [adding('Filter', 1), several(adding('Filter', 1), topic('bag'))]) {
        const h = await askedWhich();
        const resolution = await says(h, words, answer);
        expect(resolution).toMatchObject({ kind: 'refuse', reason: 'declined' });
        expect(h.words(resolution)).toBe(DECLINED);
        await expectQuestionOver(h, 'after the decline');
      }
    },
  );

  it.each(["I don't want the filter one.", "It isn't the filter one.", "Filter coffee won't do."])(
    '[T06] a short form of "not": "%s" adds nothing, though the reply proposes the addition',
    async (words) => {
      const resolution = await answered(words, adding('Filter', 1));
      expect(resolution.kind).toBe('refuse');
    },
  );

  it.each([
    'I dont want the filter one.',
    'I cannot take the filter one.',
    'I cant have filter coffee.',
    'I wont take the filter one.',
    'The filter one isnt for me.',
    'The filter one doesnt suit me.',
    'I didnt ask for filter coffee.',
    'I wouldnt take the filter one.',
    'You shouldnt add the filter one.',
    'I couldnt drink filter coffee.',
  ])(
    '[T06] a form of "not" without its apostrophe: "%s" adds nothing, though the reply proposes the addition',
    async (words) => {
      for (const quantity of [1, 2]) {
        expectNoRequest(await answered(words, adding('Filter', quantity)), String(quantity));
      }
    },
  );

  it('[T06] the words that hold back are "not" and its short forms, "never", "maybe", "perhaps" and "later"', () => {
    const forms = ["don't", "isn't", "won't", 'dont', 'cant', 'wont', 'isnt', 'doesnt', 'didnt'];
    const more = ['wouldnt', 'shouldnt', 'couldnt', 'cannot'];
    for (const word of ['not', 'never', 'maybe', 'perhaps', 'later', ...forms, ...more]) {
      expect(holdsBack(['filter', word]), word).toBe(true);
    }
    for (const word of [
      'no',
      'filter',
      'note',
      'latest',
      'now',
      'knot',
      'cant.',
      'donut',
      'want',
    ]) {
      expect(holdsBack(['the', word]), word).toBe(false);
    }
  });

  it('[T06] "none" says zero: the caller is asked to say it again, though the reply proposes one', async () => {
    const h = await askedWhich();
    const resolution = await says(h, 'Filter coffee, none.', adding('Filter', 1));
    expect(resolution).toEqual(UNUSABLE);
    await expectQuestionKept(h, 'after "none"');
  });
});

describe('[T06] "not on the bill" is not said of an item that the call has just offered', () => {
  const NAMES_IT = [
    'The filter one.',
    'Filter coffee.',
    'The second one.',
    "I don't want the filter coffee.",
    'I dont want the filter one.',
    'Filter coffee never.',
    'Filter coffee later.',
    'Not the filter one, thanks.',
    'Not the second one.',
    'No filter coffee.',
    'No, the filter one.',
  ];

  it.each(NAMES_IT)('[T06] "%s": no such line, when the reply finds no request', async (words) => {
    for (const [how, answer] of NO_REQUEST_FOUND) {
      const h = await askedWhich();
      const resolution = await says(h, words, answer);
      expectNoRequest(resolution, how);
      expect(h.words(resolution) ?? '', how).not.toMatch(/is not on (?:the|your) bill/);
    }
  });

  it.each(NAMES_IT)(
    '[T06] "%s": no such line either, when the reply is about a line: a quantity or a change of the coffee, or a request about the tea',
    async (words) => {
      const replies = [
        settingTo('Filter', 1),
        changingBy('Filter', 1),
        changingBy('Tea', 1),
        removing('Tea'),
        several(lacking('item'), removing('Tea')),
      ];
      for (const answer of replies) {
        const h = await askedWhich();
        const resolution = await says(h, words, answer);
        expectNoRequest(resolution, words);
        expect(h.words(resolution) ?? '', words).not.toMatch(/is not on (?:the|your) bill/);
      }
    },
  );

  it.each(["I don't want the filter coffee.", 'Filter coffee never.', 'Filter coffee later.'])(
    '[T06] "%s" keeps its own line with such a reply: it is declined, and the question is over',
    async (words) => {
      for (const answer of [
        settingTo('Filter', 1),
        changingBy('Filter', 1),
        changingBy('Tea', 1),
      ]) {
        const h = await askedWhich();
        const resolution = await says(h, words, answer);
        expect(resolution, words).toEqual({ kind: 'refuse', reason: 'declined', item: null });
        await expectQuestionOver(h, 'after the decline');
      }
    },
  );

  it('[T04] a question about lines of the bill is none that offers an addition: an item whose line has gone since is not on the bill', async () => {
    const lines = [...NO_COFFEE, { sku: 'COF-I', quantity: 1 }, { sku: 'COF-F', quantity: 1 }];
    for (const answer of [plainly(CLARIFY), removing('Instant')]) {
      const h = harness({ lines });
      const question = await says(h, 'Remove coffee.', plainly(CLARIFY));
      expect(question).toEqual(whichItem([h.item('COF-I'), h.item('COF-F')]));
      h.act((facades) => {
        facades.register.setQuantity('COF-F', 0);
      });
      const resolution = await says(h, 'The filter one.', answer);
      expect(resolution).toEqual({ kind: 'refuse', reason: 'notOnBill', item: h.item('COF-F') });
    }
  });

  it.each([
    "I don't want the filter coffee.",
    'I dont want the filter one.',
    'Filter coffee never.',
    'Filter coffee later.',
    'Not the second one.',
    'No filter coffee.',
  ])(
    '[T06] "%s" denies, puts off or declines: it is declined when the reply lacks an item or a count, and the question is over',
    async (words) => {
      for (const answer of [lacking('item'), lacking('count', 'Filter'), lacking('count')]) {
        const h = await askedWhich();
        const resolution = await says(h, words, answer);
        expect(resolution, words).toEqual({ kind: 'refuse', reason: 'declined', item: null });
        expect(h.words(resolution)).toBe(DECLINED);
        await expectQuestionOver(h, 'after the decline');
      }
    },
  );

  it('[T06] words that pick an item offered without a denial get the recovery prompt, and the question stays open', async () => {
    for (const words of ['The filter one.', 'The second one.']) {
      for (const answer of [lacking('item'), lacking('count')]) {
        const h = await askedWhich();
        expect(await says(h, words, answer), words).toEqual(UNUSABLE);
        await expectQuestionKept(h, words);
      }
    }
  });

  it.each(['That one.', 'It.', 'Both.'])(
    '[T06] "%s" names none of the items offered: it stays as it was, and no item is named',
    async (words) => {
      for (const answer of [plainly(CLARIFY), lacking('item'), lacking('count')]) {
        const resolution = await answered(words, answer);
        expect(resolution, words).toEqual({ kind: 'refuse', reason: 'notOnBill', item: null });
      }
    },
  );
});

describe('[T04] another request in the same words goes first, and the item is told of as left', () => {
  const topicOf = (name: 'bag' | 'talk'): object => ({
    kind: 'cashier',
    asked: { kind: 'topic', topic: { topic: name, lineId: null } },
  });

  it('[T04] a removal is read back, and the coffee is named as still to be asked for', async () => {
    const replies = [
      removing('Tea'),
      several(adding('Filter', 1), removing('Tea')),
      several(removing('Tea'), adding('Filter', 1)),
    ];
    for (const answer of replies) {
      const h = await askedWhich();
      const resolution = await says(h, 'Filter coffee and remove the tea.', answer);
      expect(resolution).toMatchObject({
        kind: 'change',
        change: { lineId: h.lineOf('TEA'), proposal: { kind: 'remove' } },
      });
      expect(leftOf(resolution)).toEqual([{ what: 'add', item: h.item('COF-F') }]);
    }
  });

  it.each([
    ['Filter coffee and call the manager.', 'talk'],
    ['Filter coffee and a bag.', 'bag'],
    ['Filter coffee with a bag.', 'bag'],
  ] as const)(
    '[T04] "%s": the request for the cashier is read back, whichever way the reply holds it',
    async (words, name) => {
      const replies = [
        topic(name),
        several(adding('Filter', 1), topic(name)),
        several(topic(name), adding('Filter', 1)),
      ];
      for (const answer of replies) {
        const h = await askedWhich();
        const resolution = await says(h, words, answer);
        expect(resolution).toMatchObject(topicOf(name));
        expect(leftOf(resolution)).toEqual([{ what: 'add', item: h.item('COF-F') }]);
      }
    },
  );

  it('[T06] telling of it drafts nothing, and the question is over: the coffee is asked for anew', async () => {
    const h = await askedWhich();
    await says(h, 'Filter coffee and remove the tea.', removing('Tea'));
    await expectQuestionOver(h, 'after the removal');
  });

  it.each([
    'Not the filter coffee and remove the tea.',
    'Filter coffee, maybe later, and remove the tea.',
    'Filter coffee, none, and remove the tea.',
  ])('[T06] "%s": an item that is denied or put off is not told of', async (words) => {
    const h = await askedWhich();
    const resolution = await says(h, words, removing('Tea'));
    expect(resolution, words).not.toMatchObject({ asked: { kind: 'addition' } });
    const told = leftOf(resolution) as readonly { readonly what: string }[];
    expect(told.filter(({ what }) => what === 'add')).toEqual([]);
  });

  it('[T04] an answer that holds nothing else is the addition, also when the reply adds a request of its own', async () => {
    const both = several(adding('Filter', 1), topic('bag'));
    expect(await answered('The filter one.', both)).toMatchObject(addition(1));
  });

  it('[T04] a bare answer for which the reply holds only another request: that one is read back, and the coffee is named as left', async () => {
    const h = await askedWhich();
    const resolution = await says(h, 'The filter one.', topic('talk'));
    expect(resolution).toMatchObject(topicOf('talk'));
    expect(leftOf(resolution)).toEqual([{ what: 'add', item: h.item('COF-F') }]);
  });

  it('[T04] a reply that holds the addition and a request that the words do not bear out is taken whole: the addition is read back', async () => {
    const both = several(adding('Filter', 1), removing('Tea'));
    for (const words of ['The filter one.', 'Filter coffee and a bag.']) {
      expect(await answered(words, both), words).toMatchObject(addition(1));
    }
  });
});

describe('[T06] words for more than one that give no number are never one unit', () => {
  const NO_NUMBER = [
    'Add a couple of filter coffees.',
    'Add a few filter coffees.',
    'Add several filter coffees.',
    'Add filter coffee twice.',
    'Add filter coffee thrice.',
    'Add double filter coffee.',
  ];
  const REPLIES: readonly Reply[] = [
    ...NO_REQUEST_FOUND,
    ['is the addition of one', adding('Filter', 1)],
    ['is the addition of two', adding('Filter', 2)],
    ['is a quantity of one', settingTo('Filter', 1)],
    ['is a quantity of two', settingTo('Filter', 2)],
    ['is a change by one', changingBy('Filter', 1)],
    ['is a change by two', changingBy('Filter', 2)],
    ['is the addition and a removal', several(adding('Filter', 1), removing('Tea'))],
    ['is what the built-in rules make of the words', undefined],
  ];

  it.each(NO_NUMBER.flatMap((words) => REPLIES.map(([how, answer]) => ({ words, how, answer }))))(
    '[T06] "$words": the caller is asked to say it again, when the reply $how',
    async ({ words, answer }) => {
      const h = harness({ lines: NO_COFFEE });
      // The recovery prompt, whatever else the reply held.
      expect(await says(h, words, answer)).toMatchObject(UNUSABLE);
    },
  );

  it.each(['lots of', 'a bunch of', 'a handful of'])(
    '[T06] "%s" gives no number either: the caller is asked to say it again, whatever the reply is',
    async (amount) => {
      for (const words of [`Add ${amount} filter coffee.`, `I want ${amount} filter coffees.`]) {
        for (const [how, answer] of REPLIES) {
          const h = harness({ lines: NO_COFFEE });
          expect(await says(h, words, answer), `${words} (${how})`).toMatchObject(UNUSABLE);
        }
      }
    },
  );

  it('[T04] "many" in a word of thanks counts nothing: "Add a filter coffee, many thanks." is one', async () => {
    const h = harness({ lines: NO_COFFEE });
    expect(await says(h, 'Add a filter coffee, many thanks.', adding('Filter', 1))).toEqual(
      addition(1),
    );
  });

  it('[T04] "some" stays one unit, and words that count no goods change nothing', async () => {
    for (const words of ['Add some filter coffee.', 'Add filter coffee in a few minutes.']) {
      const h = harness({ lines: NO_COFFEE });
      expect(await says(h, words, adding('Filter', 1)), words).toEqual(addition(1));
      const lacks = harness({ lines: NO_COFFEE });
      expect(await says(lacks, words, lacking('item')), words).toEqual(UNUSABLE);
    }
  });

  it('[T06] in the answer to the question, and in the task before it, they give no addition either', async () => {
    for (const answer of [plainly(CLARIFY), adding('Filter', 1), adding('Filter', 2)]) {
      expectNoRequest(await answered('A couple of filter coffees.', answer), 'in the answer');
      const h = await askedWhich('Add a few coffees.');
      expectNoRequest(await says(h, 'The filter one.', answer), 'in the task');
    }
  });
});

describe('[T04] the question ends when the call says that the task has ended', () => {
  it('[T04] an answer after that is none, and the question asked anew can be answered', async () => {
    const h = await askedWhich();
    h.resolver.endTask?.();
    await expectQuestionOver(h, 'after the end');

    expect(await says(h, 'Add a coffee.', lacking('item'))).toEqual(
      whichItem([h.item('COF-I'), h.item('COF-F')]),
    );
    await expectQuestionKept(h, 'asked anew');
  });
});
