import { REQUEST_TOPICS, type Intent, type IntentRequest } from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import { describe, expect, it } from 'vitest';

import { defaultFakeIntent, type IntentContext } from '../../../ai/index.js';
import type { Resolution } from '../types.js';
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
 * What the caller's own words decide about a request that changes no line (docs/FEATURES.md, F04 and
 * F05; docs/TEST_PLAN.md, T04 and T06). They can refuse a proposal or lead to a question, and never
 * make another request of it: an item of the store is added only when the reply holds that addition,
 * and a topic is about the item that the reply proposes or about none. Also what is named as still to
 * be asked. Each test scripts the reply, which is the worst case, and whatever comes out is a request
 * to read back, never one that is sent.
 *
 * The sample bill has instant coffee twice, rice, bread and tea. Filter coffee is in the store's list
 * and not on the bill. Rice comes in a bag, both coffees in a packet.
 */

checkEveryHarness();

const FILTER = { sku: 'COF-F', variant: STANDARD_VARIANT } as const;
const NO_COFFEE = [
  { sku: 'TEA', quantity: 1 },
  { sku: 'BRD', quantity: 1 },
];
const NO_RICE = [
  { sku: 'COF-I', quantity: 2 },
  { sku: 'BRD', quantity: 1 },
  { sku: 'TEA', quantity: 1 },
];
/** Both coffees on the bill, so that "the coffee" to remove is one of two lines. */
const BOTH_COFFEES_ON_BILL = [
  { sku: 'COF-I', quantity: 1 },
  { sku: 'COF-F', quantity: 1 },
  { sku: 'TEA', quantity: 1 },
];

const WHICH_COFFEE = 'Which coffee do you mean: instant coffee or filter coffee?';
const LIMIT_TO_ADD = 'A quantity to add must be from one to ninety-nine. Nothing was sent.';
const LIMIT_OF_A_LINE = 'A quantity must be from zero to ninety-nine. Nothing was sent.';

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
  (ask: 'onBill' | 'unitPrice' | 'total', label?: string): Answer =>
  (context) => ({
    kind: 'questions',
    questions: [
      label === undefined
        ? { ask, of: 'all', refs: [], number: 0 }
        : { ask, of: 'named', refs: [anyRef(context, label)], number: 0 },
    ],
  });
const topic =
  (name: (typeof REQUEST_TOPICS)[number], label?: string): Answer =>
  (context) =>
    label === undefined
      ? { kind: 'topicDraft', topic: name }
      : { kind: 'topicDraft', topic: name, ref: anyRef(context, label) };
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

const addition = (quantity: number): Resolution => ({
  kind: 'cashier',
  asked: { kind: 'addition', item: FILTER, quantity },
});
const topicOf = (name: (typeof REQUEST_TOPICS)[number], lineId: string | null = null) => ({
  kind: 'cashier',
  asked: { kind: 'topic', topic: { topic: name, lineId } },
});

/** Says it with this reply. */
function says(h: Harness, words: string, answer: Answer | undefined): Promise<Resolution> {
  h.answer(answer);
  return h.say(words);
}

/** What was left of a sentence, as the resolution names it. */
const leftOf = (resolution: Resolution): unknown =>
  'beside' in resolution ? (resolution.beside?.left ?? []) : [];

describe('[T04] an item of the store that the words ask to have is added only as the reply proposes it', () => {
  const ASKED_FOR = [
    ['lacks its item', 'Add a filter coffee.', lacking('item'), 1],
    ['is a quantity of one for it', 'Add a filter coffee.', settingTo('Filter', 1), 1],
    ['is a change by one of it', 'Add a filter coffee.', changingBy('Filter', 1), 1],
    ['lacks its count', 'I want filter coffee.', lacking('count', 'Filter'), 1],
    ['is a change by two of it', 'I want two more filter coffees.', changingBy('Filter', 2), 2],
    [
      'is a quantity of two for it',
      'I want filter coffee, two packets.',
      settingTo('Filter', 2),
      2,
    ],
    ['lacks its item', 'Please add three packets of filter coffee.', lacking('item'), 3],
  ] as const;

  it.each(ASKED_FOR)(
    '[T04] a reply that %s: "%s" is asked for again, nothing is read back and nothing else is named',
    async (_what, words, answer) => {
      const h = harness({ answer });
      expect(await h.say(words)).toEqual(UNUSABLE);
    },
  );

  it.each([...new Map(ASKED_FOR.map(([, words, , quantity]) => [words, quantity]))])(
    '[T04] "%s" with a reply that proposes the addition is the addition of %i, and nothing else is named',
    async (words, quantity) => {
      const h = harness({ answer: adding('Filter', quantity) });
      expect(await h.say(words)).toEqual(addition(quantity));
    },
  );

  it.each([
    ['Add a filter coffee.', settingTo('Filter', 3)],
    ['Add a filter coffee.', changingBy('Filter', 2)],
    ['Add two filter coffees.', settingTo('Filter', 5)],
    ['Add two filter coffees.', changingBy('Filter', 1)],
  ] as const)(
    '[T06] a number that does not follow from the words is never read back: "%s"',
    async (words, answer) => {
      const h = harness({ answer });
      expect(await h.say(words)).toEqual(UNUSABLE);
    },
  );

  it('[T06] words that say two numbers for it settle none, when the reply gives none', async () => {
    const h = harness({ answer: lacking('item') });
    const resolution = await h.say('Add two filter coffees, no, three filter coffees.');
    expect(resolution.kind).not.toBe('cashier');
    expect(resolution.kind).not.toBe('change');
  });

  it.each([
    ['Remove the filter coffee.', removing('Filter')],
    ['Remove the filter coffee.', settingTo('Filter', 0)],
    ['Remove the filter coffee.', lacking('item')],
    ['Take one filter coffee off.', changingBy('Filter', -1)],
  ] as const)(
    '[T04] words that ask for it to go keep their line: "%s" is not on the bill',
    async (words, answer) => {
      const h = harness({ answer });
      const resolution = await h.say(words);
      expect(resolution).toMatchObject({ kind: 'refuse', reason: 'notOnBill' });
      expect(h.words(resolution)).toBe('Filter coffee is not on the bill.');
    },
  );

  it('[T04] a reply about another item than the one the words name is not turned into that addition', async () => {
    const h = harness({ answer: changingBy('Tea', 1) });
    const resolution = await h.say('Add a filter coffee.');
    expect(resolution.kind).not.toBe('cashier');
    expect(resolution.kind).not.toBe('change');
  });

  it('[T04] a counting unit alone is no item: "add a bag" is not said to be about rice that is not on the bill', async () => {
    const h = harness({ lines: NO_RICE, answer: lacking('item') });
    const resolution = await h.say('Add a bag.');
    expect(resolution).toEqual(whichItem([]));
    expect(h.words(resolution)).toBe('Which item do you mean?');
  });

  it('[T04] with rice on the bill, a bag may be one of it: the caller is asked', async () => {
    const h = harness({ answer: lacking('item') });
    const resolution = await h.say('Add a bag.');
    expect(resolution).toEqual(whichItem([h.item('RIC')]));
    expect(h.words(resolution)).toBe('Do you mean rice?');
  });

  it.each([
    ['I need a bag.', NO_RICE],
    ['Add a packet.', NO_COFFEE],
    ['Add two packets.', NO_COFFEE],
  ] as const)(
    '[T04] "%s" alone is the one request there is: nothing is named as left beside it, and no item',
    async (words, lines) => {
      const h = harness({ lines, answer: lacking('item') });
      const resolution = await h.say(words);
      expect([whichItem([]), UNUSABLE]).toContainEqual(resolution);
    },
  );
});

describe('[F04] a number that cannot be asked for', () => {
  it.each([
    ['says the number is out of range', lacking('range', 'Filter')],
    ['says so and names no item', lacking('range')],
    ['proposes the most that a request can hold', adding('Filter', 99)],
    ['takes it for a quantity of the most', settingTo('Filter', 99)],
  ] as const)(
    '[F04] an item to be added is refused with the limits of an addition, when the reply %s',
    async (_what, answer) => {
      const h = harness({ answer });
      const resolution = await h.say('Add 150 filter coffees.');
      expect(resolution).toMatchObject({ kind: 'refuse', reason: 'quantityOutOfRange' });
      expect(h.words(resolution)).toBe(LIMIT_TO_ADD);
    },
  );

  it('[F04] a line on the bill keeps its own limits, word for word', async () => {
    const h = harness({ answer: lacking('range', 'Tea') });
    const resolution = await h.say('Make the tea 150.');
    expect(resolution).toMatchObject({ kind: 'refuse', reason: 'quantityOutOfRange' });
    expect(resolution).not.toHaveProperty('toAdd');
    expect(h.words(resolution)).toBe(LIMIT_OF_A_LINE);
  });
});

describe('[T04] "add a coffee" with one coffee on the bill and another in the store', () => {
  it.each([
    ['names no item', lacking('item')],
    ['picks the filter coffee', adding('Filter', 1)],
    ['picks the instant coffee as an addition', adding('Instant', 1)],
    ['picks the instant coffee as one more of its line', changingBy('Instant', 1)],
  ] as const)('[T04] the caller is asked which, when the reply %s', async (_what, answer) => {
    const h = harness({ answer });
    const resolution = await h.say('Add a coffee.');
    expect(resolution).toEqual(whichItem([h.item('COF-I'), h.item('COF-F')]));
    expect(h.words(resolution)).toBe(WHICH_COFFEE);
  });

  it.each(['One more coffee.', 'Add one more coffee.', 'Another packet of the coffee, please.'])(
    '[T04] words that ask for more of what is on the bill stay a change of that line: "%s"',
    async (words) => {
      const h = harness({ answer: changingBy('Instant', 1) });
      expect(await h.say(words)).toMatchObject({
        kind: 'change',
        change: { lineId: h.lineOf('COF-I'), proposal: { kind: 'setQuantity', quantity: 3 } },
      });
    },
  );

  it('[T04] the answer to that question: the one on the bill is one more of its line, the other an addition', async () => {
    const onBill = harness();
    await says(onBill, 'Add a coffee.', lacking('item'));
    expect(await says(onBill, 'The instant one.', changingBy('Instant', 1))).toMatchObject({
      kind: 'change',
      change: { lineId: onBill.lineOf('COF-I'), proposal: { kind: 'setQuantity', quantity: 3 } },
    });

    const inStore = harness();
    await says(inStore, 'Add a coffee.', lacking('item'));
    expect(await says(inStore, 'The filter one.', adding('Filter', 1))).toEqual(addition(1));
  });
});

describe('[T04] the answer to the question which item of the store is to be added', () => {
  /** "Add a coffee." with no coffee on the bill: the call has asked which one. */
  async function askedWhich(task = 'Add a coffee.'): Promise<Harness> {
    const h = harness({ lines: NO_COFFEE });
    const question = await says(h, task, lacking('item'));
    expect(question).toEqual(whichItem([h.item('COF-I'), h.item('COF-F')]));
    return h;
  }

  it.each([
    ['asks for a clarification', plainly(CLARIFY)],
    ['lacks its item', lacking('item')],
    ['lacks its count', lacking('count', 'Filter')],
    ['asks whether it is on the bill', asking('onBill', 'Filter')],
    ['asks for its price', asking('unitPrice', 'Filter')],
    ['cannot help with it', plainly({ kind: 'unsupported' })],
    ['makes no sense of it', plainly({ kind: 'nonsense' })],
    ['is a topic for the cashier', topic('itemNotInStore')],
    ['is several requests, none of them an addition', several(lacking('item'), removing('Tea'))],
  ] as const)(
    '[T06] words that name one of the items offered are no addition by themselves, when the reply %s',
    async (_what, answer) => {
      for (const words of ['The filter one.', 'Filter coffee.', 'The filter coffee, please.']) {
        const h = await askedWhich();
        const resolution = await says(h, words, answer);
        expect(resolution, words).not.toMatchObject({ asked: { kind: 'addition' } });
        expect(resolution.kind, words).not.toBe('change');
      }
    },
  );

  it.each([
    ['Add a coffee.', 'The filter one.', 1],
    ['Add a coffee.', 'Filter coffee.', 1],
    ['Add a coffee.', 'The filter coffee, please.', 1],
    ['Add a coffee.', 'Two of the filter one.', 2],
    ['Add three coffees.', 'The filter one.', 3],
  ] as const)(
    '[T04] [T06] after "%s" the built-in rules propose the addition for "%s": it is read back with the item and the number of that proposal, %i',
    async (task, words, quantity) => {
      const h = await askedWhich(task);
      let proposed: Intent | undefined;
      let filter: string | undefined;
      const resolution = await says(h, words, (context) => {
        filter = anyRef(context, 'Filter');
        proposed = defaultFakeIntent(context);
        return proposed;
      });
      expect(filter).toBeDefined();
      expect(proposed).toEqual({ kind: 'addDraft', ref: filter, quantity });
      expect(resolution).toEqual(addition(quantity));
    },
  );

  it.each([
    ['is a quantity of one of it', settingTo('Filter', 1)],
    ['is one more of it', changingBy('Filter', 1)],
    ['is one more of another item', changingBy('Tea', 1)],
    [
      'lacks its item beside one more of another item',
      several(lacking('item'), changingBy('Tea', 1)),
    ],
  ] as const)(
    '[T06] only the addition of that very item is a proposal of it: the words are asked for again, with or without a verb, when the reply %s',
    async (_what, answer) => {
      const sentences = [
        'The filter one.',
        'I want the filter coffee.',
        'Give me two filter coffees.',
      ];
      for (const words of sentences) {
        const h = await askedWhich();
        expect(await says(h, words, answer), words).toEqual(UNUSABLE);
        // The question is still open: the same answer is read back once the reply holds the addition.
        expect(await says(h, 'The filter one.', adding('Filter', 1)), words).toEqual(addition(1));
      }
    },
  );

  it('[T04] with a reply that proposes the addition, the number is the one that the words say, in the answer or in the task, and one without', async () => {
    const bare = await askedWhich();
    expect(await says(bare, 'The filter one.', adding('Filter', 1))).toEqual(addition(1));
    const inAnswer = await askedWhich();
    expect(await says(inAnswer, 'Filter coffee, two of them.', adding('Filter', 2))).toEqual(
      addition(2),
    );
    const inTask = await askedWhich('Add three coffees.');
    expect(await says(inTask, 'The filter one.', adding('Filter', 3))).toEqual(addition(3));

    // Without such a reply the same words are asked for again.
    const alone = await askedWhich('Add three coffees.');
    expect(await says(alone, 'The filter one.', plainly(CLARIFY))).toEqual(UNUSABLE);
  });

  it('[T06] two numbers settle none, and a number that no addition can have is left to the reply, which alone can have it refused with its limits', async () => {
    const two = await askedWhich('Add three coffees.');
    const unsettled = await says(two, 'Two filter coffees.', plainly(CLARIFY));
    expect(unsettled.kind).not.toBe('cashier');

    // Two hundred is no number from one to ninety-nine, so the words are no answer by themselves.
    const many = await askedWhich();
    expect(await says(many, 'Two hundred filter coffees.', plainly(CLARIFY))).toEqual(UNUSABLE);

    const told = await askedWhich();
    const refused = await says(told, 'Two hundred filter coffees.', lacking('range'));
    expect(refused).toMatchObject({ kind: 'refuse', reason: 'quantityOutOfRange' });
    expect(told.words(refused)).toBe(LIMIT_TO_ADD);
  });

  const PICKS_NONE = ['Yes.', 'Okay.', 'No.', 'Not the filter one.', 'Neither.', 'Coffee.'];

  it.each(PICKS_NONE)(
    '[T06] "%s" picks no item: nothing is read back, when the reply holds no request',
    async (words) => {
      for (const answer of [plainly(CLARIFY), lacking('item'), plainly({ kind: 'unsupported' })]) {
        const h = await askedWhich();
        const resolution = await says(h, words, answer);
        expect(resolution.kind, words).not.toBe('cashier');
        expect(resolution.kind, words).not.toBe('change');
      }
    },
  );

  it.each(PICKS_NONE)(
    '[T06] "%s" picks no item: no addition comes of it, whatever the reply proposes',
    async (words) => {
      const replies = [topic('talk'), adding('Filter', 1), adding('Instant', 1), lacking('count')];
      for (const answer of replies) {
        const h = await askedWhich();
        const resolution = await says(h, words, answer);
        expect(resolution, words).not.toMatchObject({ asked: { kind: 'addition' } });
        expect(resolution.kind, words).not.toBe('change');
      }
    },
  );

  it('[T04] a request or a question of its own in the same words goes first', async () => {
    const removes = await askedWhich();
    expect(await says(removes, 'Remove the tea.', removing('Tea'))).toMatchObject({
      kind: 'change',
      change: { lineId: removes.lineOf('TEA'), proposal: { kind: 'remove' } },
    });

    const asks = await askedWhich();
    const price = await says(asks, 'How much is the filter one?', asking('unitPrice', 'Filter'));
    expect(price.kind).toBe('questions');

    const both = await askedWhich();
    const total = await says(both, 'The filter one, and what is my total?', asking('total'));
    expect(total.kind).not.toBe('cashier');
  });

  it('[T04] only while that question is the last thing asked: not after other words were answered, and not after another question', async () => {
    const answered = await askedWhich();
    expect((await says(answered, 'What is my total?', asking('total'))).kind).toBe('questions');
    expect((await says(answered, 'The filter one.', plainly(CLARIFY))).kind).not.toBe('cashier');

    const asked = await askedWhich();
    expect(await says(asked, 'Change the tea.', lacking('count', 'Tea'))).toMatchObject({
      kind: 'clarify',
      question: { kind: 'howManyRemain' },
    });
    expect((await says(asked, 'The filter one.', plainly(CLARIFY))).kind).not.toBe('cashier');
  });

  it('[T06] not when the item has come on the bill since the question', async () => {
    const h = await askedWhich();
    h.act((facades) => {
      facades.register.scan('COF-F');
    });
    const resolution = await says(h, 'The filter one.', plainly(CLARIFY));
    expect(resolution.kind).not.toBe('cashier');
  });

  it('[T04] a reply that holds the addition itself goes the usual way, with its own count checked', async () => {
    const usual = await askedWhich();
    expect(await says(usual, 'The filter one.', adding('Filter', 1))).toEqual(addition(1));
    const beside = await askedWhich();
    const both = several(adding('Filter', 1), topic('bag'));
    expect(await says(beside, 'The filter one.', both)).toMatchObject(addition(1));
    const wrong = await askedWhich();
    expect((await says(wrong, 'The filter one.', adding('Filter', 4))).kind).not.toBe('cashier');
    const other = await askedWhich();
    const instant = await says(other, 'The filter one.', adding('Instant', 1));
    expect(instant).not.toMatchObject({ asked: { kind: 'addition' } });
  });

  it('[T04] a question about items of the bill is not answered by this rule', async () => {
    const h = harness({ lines: BOTH_COFFEES_ON_BILL });
    const question = await says(h, 'Remove the coffee.', lacking('item'));
    expect(question).toEqual(whichItem([h.item('COF-I'), h.item('COF-F')]));
    const resolution = await says(h, 'The filter one.', plainly(CLARIFY));
    expect(resolution.kind).not.toBe('cashier');

    // Nor when the line of that coffee has gone since: then it is not on the bill, and is said so.
    const gone = harness({ lines: BOTH_COFFEES_ON_BILL });
    await says(gone, 'Remove the coffee.', lacking('item'));
    gone.act((facades) => {
      facades.register.setQuantity('COF-F', 0);
    });
    const refused = await says(gone, 'The filter one.', plainly(CLARIFY));
    expect(refused).toEqual({ kind: 'refuse', reason: 'notOnBill', item: gone.item('COF-F') });
    expect(gone.words(refused)).toBe('Filter coffee is not on the bill.');
  });
});

describe('[T04] words that only confirm or approve are no request for the cashier', () => {
  it.each(['Yes please.', 'Send it.', 'Approve my request.', 'I confirm, go ahead.', 'Okay, yes.'])(
    '[T04] "%s" is what the call cannot help with, whatever topic the reply proposes',
    async (words) => {
      for (const name of ['talk', 'bag', 'itemQuestion'] as const) {
        const h = harness({ answer: topic(name) });
        expect(await h.say(words), name).toEqual({
          kind: 'refuse',
          reason: 'unsupported',
          item: null,
        });
      }
    },
  );

  it.each(['Can you call someone?', 'Send someone to help me, please.', 'I agree, but call him.'])(
    '[F05] words that ask for somebody are still a request: "%s"',
    async (words) => {
      const h = harness({ answer: topic('talk') });
      expect(await h.say(words)).toEqual(topicOf('talk'));
    },
  );

  it('[T06] after a question of the call they answer nothing, and the question stays open', async () => {
    const h = harness({ lines: NO_COFFEE });
    await says(h, 'Add a coffee.', lacking('item'));
    const resolution = await says(h, 'Yes please.', topic('talk'));
    expect(resolution.kind).not.toBe('cashier');
    expect(await says(h, 'The filter one.', adding('Filter', 1))).toEqual(addition(1));
  });
});

describe('[T04] the item of a topic is the one that the reply proposes, or none', () => {
  const NAMING = [
    ['Is the tea strong, ask him.', 'itemQuestion', 'TEA', 'Rice'],
    ['I have a question for the cashier about the tea.', 'itemQuestion', 'TEA', 'Bread'],
    ['The bread packet is open.', 'itemReplacement', 'BRD', 'Rice'],
  ] as const;

  it.each(NAMING)(
    '[T04] "%s" is asked for again, and nothing is read back, when the reply refers to another item than the one it names',
    async (words, name, _sku, proposed) => {
      const h = harness({ answer: topic(name, proposed) });
      expect(await h.say(words)).toEqual(UNUSABLE);
    },
  );

  it.each(NAMING)(
    '[T04] "%s" is about the item it names, when the reply refers to that one',
    async (words, name, sku) => {
      const h = harness({ answer: topic(name, sku === 'TEA' ? 'Tea' : 'Bread') });
      expect(await h.say(words)).toEqual(topicOf(name, h.lineOf(sku)));
    },
  );

  it.each([
    ['I want to ask the cashier about one of the items.', 'itemQuestion'],
    ['Something here is torn.', 'itemReplacement'],
  ] as const)(
    '[T04] "%s" names no item and points at none: the topic goes without one, whatever the reply refers to',
    async (words, name) => {
      const h = harness({ answer: topic(name, 'Rice') });
      expect(await h.say(words)).toEqual(topicOf(name));
    },
  );

  it.each([
    ['Please see to this for me.', 'itemQuestion'],
    ['This is torn.', 'itemReplacement'],
    ['Can the cashier tell me more about it?', 'itemQuestion'],
  ] as const)(
    '[T04] "%s" points at a thing and names none: with nothing said before that it could mean, the item of the reply stands and is read back; after words about another item it does not',
    async (words, name) => {
      const fresh = harness({ answer: topic(name, 'Bread') });
      expect(await fresh.say(words)).toEqual(topicOf(name, fresh.lineOf('BRD')));

      const after = harness();
      await says(after, 'How much is the tea?', asking('unitPrice', 'Tea'));
      expect(await says(after, words, topic(name, 'Bread'))).toEqual(topicOf(name));
    },
  );

  it('[T04] words that point at the item the call remembers are about it, and about no other', async () => {
    const remembered = harness();
    await says(remembered, 'How much is the tea?', asking('unitPrice', 'Tea'));
    expect(
      await says(remembered, 'Ask the cashier about it.', topic('itemQuestion', 'Tea')),
    ).toEqual(topicOf('itemQuestion', remembered.lineOf('TEA')));

    const other = harness();
    await says(other, 'How much is the tea?', asking('unitPrice', 'Tea'));
    expect(await says(other, 'Ask the cashier about it.', topic('itemQuestion', 'Rice'))).toEqual(
      topicOf('itemQuestion'),
    );
  });

  it('[T04] two items named: the topic is about the one of the reply when it is one of them, and the words are asked for again when it is neither', async () => {
    const h = harness({ answer: topic('itemQuestion', 'Tea') });
    expect(await h.say('Ask the cashier about the tea and the rice.')).toEqual(
      topicOf('itemQuestion', h.lineOf('TEA')),
    );
    const neither = harness({ answer: topic('itemQuestion', 'Bread') });
    expect(await neither.say('Ask the cashier about the tea and the rice.')).toEqual(UNUSABLE);
  });
});

describe('[T04] what is named as still to be asked', () => {
  const BAG = { what: 'cashier', item: null, topic: 'bag' };

  it.each([
    ['rice on the bill', undefined],
    ['no rice on the bill', NO_RICE],
  ] as const)(
    '[T04] a bag beside another request is no bag of rice, with %s',
    async (_rice, lines) => {
      const make = (answer: Answer): Harness =>
        harness({ ...(lines === undefined ? {} : { lines }), answer });

      const change = make(several(removing('Bread'), topic('bag')));
      const first = await change.say('Remove the bread and add a bag.');
      expect(first.kind).toBe('change');
      expect(leftOf(first)).toEqual([BAG]);

      const two = make(several(topic('bag'), topic('receipt')));
      const bag = await two.say('Add a bag and a receipt.');
      expect(bag).toMatchObject(topicOf('bag'));
      expect(leftOf(bag)).toEqual([{ what: 'cashier', item: null, topic: 'receipt' }]);

      const talk = make(several(topic('bag'), topic('talk')));
      expect(leftOf(await talk.say('Please add a bag and call someone.'))).toEqual([
        { what: 'cashier', item: null, topic: 'talk' },
      ]);

      const packing = make(several(topic('packingHelp'), topic('bag')));
      expect(leftOf(await packing.say('I need help with packing and a bag.'))).toEqual([BAG]);

      const counted = make(several(removing('Bread'), topic('bag')));
      expect(leftOf(await counted.say('Remove the bread and add two bags.'))).toEqual([BAG]);

      const both = make(several(topic('bag'), topic('receipt')));
      const bags = await both.say('Two bags and the receipt, please.');
      expect(bags).toMatchObject(topicOf('bag'));
      expect(leftOf(bags)).toEqual([{ what: 'cashier', item: null, topic: 'receipt' }]);
    },
  );

  it.each([
    ['Add two packets and I need a bag.', 'bag'],
    ['Add two packets and give me the receipt.', 'receipt'],
    ['Add two packets and call the cashier.', 'talk'],
  ] as const)(
    '[T04] a counted thing that the topic cannot be about is named, without an item: "%s"',
    async (words, name) => {
      const h = harness({ answer: topic(name) });
      const resolution = await h.say(words);
      expect(resolution).toMatchObject(topicOf(name));
      expect(leftOf(resolution)).toEqual([{ what: 'quantity', item: null }]);
    },
  );

  it.each([
    ['I want a packet of biscuits.', 'itemNotInStore'],
    ['Can I have a box to carry these?', 'packingHelp'],
    ['This packet is torn, I want another packet.', 'itemReplacement'],
    ['I have a question about a packet.', 'itemQuestion'],
  ] as const)(
    '[T04] a counted thing that may be what the topic is about is no request of its own: "%s"',
    async (words, name) => {
      const alone = harness({ answer: topic(name) });
      expect(leftOf(await alone.say(words)), words).toEqual([]);

      const beside = harness({ answer: several(removing('Bread'), topic(name)) });
      const first = await beside.say(`Remove the bread. ${words}`);
      expect(first.kind).toBe('change');
      expect(leftOf(first), words).toEqual([{ what: 'cashier', item: null, topic: name }]);
    },
  );

  it('[T04] a request that the reply leaves out beside a topic is named', async () => {
    const onlyBag = harness({ answer: topic('bag') });
    const bag = await onlyBag.say('Remove the tea and I need a bag.');
    expect(bag).toMatchObject(topicOf('bag'));
    expect(leftOf(bag)).toEqual([{ what: 'remove', item: onlyBag.item('TEA') }]);

    const onlyRemoval = harness({ answer: removing('Tea') });
    const removal = await onlyRemoval.say('Remove the tea and I need a bag.');
    expect(removal.kind).toBe('change');
    expect(leftOf(removal)).toEqual([BAG]);

    const onlyCoffee = harness({ answer: adding('Filter', 1) });
    const coffee = await onlyCoffee.say('Add a filter coffee and a bag.');
    expect(coffee).toMatchObject(addition(1));
    expect(leftOf(coffee)).toEqual([BAG]);
  });

  it.each([
    'I need a bag.',
    'Can I get a bag for the rice?',
    'A bag, please.',
    'Add a bag.',
    'Add two bags.',
    'I need two bags.',
    'Two more bags, please.',
    'Give me bags.',
  ])('[T04] "%s" is the bag alone, with rice on the bill or not', async (words) => {
    for (const lines of [undefined, NO_RICE]) {
      const h = harness({ ...(lines === undefined ? {} : { lines }), answer: topic('bag') });
      expect(await h.say(words), words).toEqual(topicOf('bag'));
    }
  });

  it('[T04] a topic alone names nothing that the words do not ask', async () => {
    const about = harness({ answer: topic('itemQuestion', 'Tea') });
    expect(await about.say('Ask the cashier whether the tea is strong.')).toEqual(
      topicOf('itemQuestion', about.lineOf('TEA')),
    );
  });

  it('[T04] each topic that is left carries what it is, in the order said', async () => {
    const h = harness({ answer: several(topic('bag'), topic('receipt'), topic('packingHelp')) });
    const resolution = await h.say('I need a bag, a receipt and help with packing.');
    expect(resolution).toMatchObject(topicOf('bag'));
    expect(leftOf(resolution)).toEqual([
      { what: 'cashier', item: null, topic: 'receipt' },
      { what: 'cashier', item: null, topic: 'packingHelp' },
    ]);
  });

  it('[T04] a topic that is left is about the item of the reply when the words name it, and otherwise about none', async () => {
    const named = harness({ answer: several(removing('Bread'), topic('itemQuestion', 'Tea')) });
    expect(leftOf(await named.say('Remove the bread and ask the cashier about the tea.'))).toEqual([
      { what: 'cashier', item: named.item('TEA'), topic: 'itemQuestion' },
    ]);
    const other = harness({ answer: several(removing('Bread'), topic('itemQuestion', 'Rice')) });
    expect(leftOf(await other.say('Remove the bread and ask the cashier about the tea.'))).toEqual([
      { what: 'cashier', item: null, topic: 'itemQuestion' },
    ]);
  });

  it('[T04] a request that fits an item by its counting unit alone is named without an item', async () => {
    const h = harness({ answer: removing('Bread') });
    const resolution = await h.say('Remove the bread and add a packet.');
    expect(resolution.kind).toBe('change');
    expect(leftOf(resolution)).toEqual([{ what: 'quantity', item: null }]);
  });

  it('[T04] a refused addition is not replaced by the request after it', async () => {
    const h = harness({ answer: several(adding('Filter', 99), topic('bag')) });
    const resolution = await h.say('Add two hundred filter coffees and I need a bag.');
    expect(resolution).toMatchObject({ kind: 'refuse', reason: 'quantityOutOfRange' });
    expect(h.words(resolution)).toBe(LIMIT_TO_ADD);
    expect(leftOf(resolution)).toEqual([BAG]);
  });
});
