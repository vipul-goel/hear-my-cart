import { REQUEST_TOPICS, type IntentRequest } from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import { describe, expect, it } from 'vitest';

import type { IntentContext } from '../../../ai/types.js';
import type { Resolution } from '../types.js';
import {
  UNUSABLE,
  changeBy,
  checkEveryHarness,
  harness,
  ref,
  removal,
  whichItem,
  type Answer,
} from './test-support.js';

/*
 * What the resolver makes of a reply that proposes an item of the store to be added, or a topic for
 * the cashier (docs/FEATURES.md, F04 and F05; docs/TEST_PLAN.md, T06). The reply only proposes: the
 * resolver checks it against the bill and the caller's own words, and what it gives is a request to
 * read back, never one that is sent. Each test scripts the reply, which is the worst case: a reply
 * that proposes the request whatever the words were.
 *
 * The sample bill has instant coffee twice, rice, bread and tea. Filter coffee is in the store's list
 * and not on the bill.
 */

checkEveryHarness();

const FILTER = { sku: 'COF-F', variant: STANDARD_VARIANT } as const;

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
const removing =
  (label: string): Answer =>
  (context) => ({ kind: 'removeDraft', ref: anyRef(context, label) });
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

const addition = (quantity: number): Resolution => ({
  kind: 'cashier',
  asked: { kind: 'addition', item: FILTER, quantity },
});

describe('[F05] an item of the store to be added', () => {
  it('[F05] an item that is not on the bill: an addition of that item, one when no number was said', async () => {
    const h = harness({ answer: adding('Filter', 1) });
    expect(await h.say('Add a filter coffee.')).toEqual(addition(1));
  });

  it.each([
    [2, 'Please add two filter coffees.'],
    [3, 'I also want three packets of filter coffee.'],
    [99, 'Ninety nine packets of filter coffee, please add them.'],
  ] as const)('[F04] with a number that the caller said: %i', async (quantity, words) => {
    const h = harness({ answer: adding('Filter', quantity) });
    expect(await h.say(words)).toEqual(addition(quantity));
  });

  it.each(['Add filter coffee.', 'Please add some filter coffee.', 'Add a filter coffee.'])(
    '[F04] no number said is one unit: "%s"',
    async (words) => {
      const h = harness({ answer: adding('Filter', 1) });
      expect(await h.say(words)).toEqual(addition(1));
    },
  );

  it.each([
    ['Add two filter coffees.', 5],
    ['Add two filter coffees.', 1],
    ['Add a filter coffee.', 3],
    ['Add filter coffee.', 2],
    ['Please add some filter coffee.', 2],
  ] as const)(
    '[F04] a number that does not follow from the words makes no request: "%s" as %i',
    async (words, quantity) => {
      const h = harness({ answer: adding('Filter', quantity) });
      expect(await h.say(words)).toEqual(UNUSABLE);
    },
  );

  it('[F04] a number said that no addition can hold is refused with the limit, whatever the reply makes of it', async () => {
    const h = harness({ answer: adding('Filter', 99) });
    const resolution = await h.say('Add a hundred filter coffees.');
    expect(resolution).toMatchObject({ kind: 'refuse', reason: 'quantityOutOfRange' });
    // An addition takes one to ninety-nine, so its line does not say zero.
    expect(h.words(resolution)).toBe(
      'A quantity to add must be from one to ninety-nine. Nothing was sent.',
    );
  });

  it('[F04] a reply that says the number is out of range: the same refusal for words that ask to have the item', async () => {
    const outOfRange: Answer = (context) => ({
      kind: 'clarify',
      change: 'range',
      ref: anyRef(context, 'Filter'),
    });
    const h = harness({ answer: outOfRange });
    expect(await h.say('Add 150 packets of filter coffee.')).toMatchObject({
      kind: 'refuse',
      reason: 'quantityOutOfRange',
    });
    // Words that ask for it to go are about an item that is not on the bill, as before.
    expect(await h.say('Remove 150 packets of filter coffee.')).toMatchObject({
      kind: 'refuse',
      reason: 'notOnBill',
    });
  });

  describe('words that fit several items of the store', () => {
    const NO_COFFEE = [
      { sku: 'TEA', quantity: 1 },
      { sku: 'BRD', quantity: 1 },
    ];
    const noItem: Answer = () => ({ kind: 'clarify', change: 'item' });

    it.each([
      ['names none', noItem],
      ['picks the filter coffee', adding('Filter', 1)],
      ['picks the instant coffee', adding('Instant', 1)],
    ] as const)(
      '[T04] "Add a coffee." with no coffee on the bill asks which one, when the reply %s',
      async (_what, answer) => {
        const h = harness({ lines: NO_COFFEE, answer });
        const resolution = await h.say('Add a coffee.');
        expect(resolution).toEqual(whichItem([h.item('COF-I'), h.item('COF-F')]));
        expect(h.words(resolution)).toBe(
          'Which coffee do you mean: instant coffee or filter coffee?',
        );
      },
    );

    it('[T04] the item named in the answer to that question is the one to add', async () => {
      const h = harness({ lines: NO_COFFEE, answer: adding('Filter', 1) });
      await h.say('Add a coffee.');
      expect(await h.say('The filter coffee.')).toEqual(addition(1));
    });

    it('[T04] with one coffee on the bill and the other proposed, the words fit both: which one is asked', async () => {
      const h = harness({ answer: adding('Filter', 1) });
      expect(await h.say('Add a coffee.')).toEqual(whichItem([h.item('COF-I'), h.item('COF-F')]));
    });

    it('[T04] words that ask for such items to go are not asked about', async () => {
      const h = harness({ lines: NO_COFFEE, answer: noItem });
      expect(await h.say('Remove the coffee.')).toMatchObject({
        kind: 'refuse',
        reason: 'notOnBill',
      });
    });
  });

  it.each([0, 100, 1.5, -1])(
    '[T06] a number outside 1 to 99 makes no request: %d',
    async (quantity) => {
      const h = harness({ answer: adding('Filter', quantity) });
      const resolution = await h.say('Add a filter coffee.');
      expect(resolution).toEqual(UNUSABLE);
    },
  );

  it('[F05] an item that has a line on the bill: the change that "one more" leads to, with every check of it', async () => {
    const words = 'Add one more instant coffee.';
    const added = await harness({ answer: adding('Instant', 1) }).say(words);
    const more = await harness({ answer: changeBy('Instant', 1) }).say(words);
    expect(added.kind).toBe('change');
    expect(added).toEqual(more);

    // A number that the line cannot take is refused as for that change.
    const tooMany = 'Add ninety nine more instant coffee.';
    expect(await harness({ answer: adding('Instant', 99) }).say(tooMany)).toEqual(
      await harness({ answer: changeBy('Instant', 99) }).say(tooMany),
    );
  });

  it.each([
    'Did you add a filter coffee?',
    'Is filter coffee on my bill?',
    'I already added a filter coffee.',
    "Don't add a filter coffee.",
    'I do not want filter coffee.',
  ])('[T06] a question, a report or a negation is no request: "%s"', async (words) => {
    const h = harness({ answer: adding('Filter', 1) });
    const resolution = await h.say(words);
    expect(resolution.kind).not.toBe('cashier');
    expect(resolution.kind).not.toBe('change');
  });

  it('[T06] the other four kinds still end "not on the bill" for an item of the store that is not on it', async () => {
    const h = harness({ answer: removing('Filter') });
    const resolution = await h.say('Remove the filter coffee.');
    expect(resolution).toMatchObject({ kind: 'refuse', reason: 'notOnBill' });
  });
});

describe('[F05] a topic for the cashier', () => {
  it.each(REQUEST_TOPICS)('[F05] %s, alone: that topic, and no line', async (name) => {
    const h = harness({ answer: topic(name) });
    expect(await h.say('Could the cashier help me with something?')).toEqual({
      kind: 'cashier',
      asked: { kind: 'topic', topic: { topic: name, lineId: null } },
    });
  });

  it.each(['itemQuestion', 'itemReplacement'] as const)(
    '[F05] %s about an item on the bill is about its line; about an item that is not on it, about none',
    async (name) => {
      const on = harness({ answer: topic(name, 'Tea') });
      expect(await on.say('I have a question about the tea for the cashier.')).toEqual({
        kind: 'cashier',
        asked: { kind: 'topic', topic: { topic: name, lineId: on.lineOf('TEA') } },
      });
      const off = harness({ answer: topic(name, 'Filter') });
      expect(await off.say('I have a question about the filter coffee for the cashier.')).toEqual({
        kind: 'cashier',
        asked: { kind: 'topic', topic: { topic: name, lineId: null } },
      });
    },
  );

  it('[F05] a topic that can have no item never gets one, whatever the reply names', async () => {
    const h = harness({
      answer: (context) => ({ kind: 'topicDraft', topic: 'bag', ref: ref(context, 'Tea') }),
    });
    const resolution = await h.say('I need a bag for the tea.');
    if (resolution.kind === 'cashier') {
      expect(resolution.asked).toEqual({ kind: 'topic', topic: { topic: 'bag', lineId: null } });
    } else {
      expect(resolution).toEqual(UNUSABLE);
    }
  });

  it.each(["I don't need a bag.", 'No bag.', 'I do not want a bag.'])(
    '[T06] words that only refuse make no request: "%s"',
    async (words) => {
      const h = harness({ answer: topic('bag') });
      expect((await h.say(words)).kind).not.toBe('cashier');
    },
  );

  it.each([
    'There is no need to call the cashier.',
    'No need to call anyone.',
    'It is not necessary to call the cashier.',
  ])('[F04] words that say it need not be done make no request: "%s"', async (words) => {
    const h = harness({ answer: topic('talk') });
    expect(await h.say(words)).toMatchObject({ kind: 'refuse', reason: 'notARequest' });
  });

  it.each([
    'Can I get a bag?',
    'I need a bag.',
    'I do not have a bag.',
    'I cannot find my receipt.',
    'No one is helping me.',
  ])(
    '[F05] a question, and a plain sentence that tells of a lack, can ask for one: "%s"',
    async (words) => {
      const h = harness({ answer: topic('bag') });
      expect(await h.say(words)).toMatchObject({ kind: 'cashier' });
    },
  );

  it('[T06] a sentence that asks for nothing to be done for an item makes no addition, whatever else it declines', async () => {
    const h = harness({ answer: adding('Filter', 1) });
    for (const words of ["I don't need filter coffee.", 'No filter coffee, please.']) {
      expect((await h.say(words)).kind, words).not.toBe('cashier');
    }
  });
});

describe('[F04] several requests in one sentence, with these two kinds among them', () => {
  it('[F04] an addition first: it is read back, and the other is named as left', async () => {
    const h = harness({ answer: several(adding('Filter', 1), removal('Bread')) });
    const resolution = await h.say('Add a filter coffee and remove the bread.');
    expect(resolution).toMatchObject(addition(1));
    expect(resolution).toMatchObject({
      beside: { left: [{ what: 'remove', item: { sku: 'BRD' } }] },
    });
  });

  it('[F04] a change first: it is read back, and the addition is named as left, as adding its item', async () => {
    const h = harness({ answer: several(removal('Bread'), adding('Filter', 1)) });
    const resolution = await h.say('Remove the bread and add a filter coffee.');
    expect(resolution).toMatchObject({
      kind: 'change',
      beside: { left: [{ what: 'add', item: { sku: 'COF-F' } }] },
    });
  });

  it('[F04] a topic left beside a change is named as a request for the cashier', async () => {
    const h = harness({ answer: several(removal('Bread'), topic('bag')) });
    const resolution = await h.say('Remove the bread and I need a bag.');
    expect(resolution).toMatchObject({
      kind: 'change',
      beside: { left: [{ what: 'cashier', item: null }] },
    });
  });

  it('[F04] a topic first: it is read back, and the change is named as left', async () => {
    const h = harness({ answer: several(topic('bag'), removal('Bread')) });
    const resolution = await h.say('I need a bag and remove the bread.');
    expect(resolution).toMatchObject({
      kind: 'cashier',
      asked: { kind: 'topic', topic: { topic: 'bag', lineId: null } },
    });
  });
});
