import type { Intent, IntentRef } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  ITEMS,
  NOTHING_HERE,
  NUMBER_A,
  ON_SCREEN,
  SENDING,
  hearBillOut,
  hearUntilSilent,
  inventedItemAnswer,
  openParty,
  openWorld,
  plainAnswer,
  type OpeningBill,
  type Party,
  type World,
} from './helpers/index.js';
import {
  ADD_ONE_FILTER_COFFEE,
  A_FILTER_COFFEE,
  DONE_LINE,
  EVERY_TOPIC,
  HOW_TO_ANSWER,
  TWO_FILTER_COFFEES,
  aboutStoreItem,
  askInWords,
  billNow,
  byItsWords,
  expectWordsKept,
  hearAll,
  wordsPassedOn,
} from './more-requests-call-support.js';
import { activeLines } from './more-requests-support.js';
import { expectNoKey, linkedBySpeech, received } from './spoken-support.js';
import { answer } from './t06-spoken-support.js';

/*
 * How the words of a caller lead to an item being asked for or to the cashier's help, on whole calls
 * (docs/TEST_PLAN.md, T04; docs/FEATURES.md, F04): what is unclear is asked about, what is no request
 * drafts nothing whatever the model proposes, and everything that is drafted is read back first.
 */

interface OnCall extends Party {
  readonly world: World;
}

async function onCall(bill: OpeningBill = 'sample'): Promise<OnCall> {
  const world = await openWorld();
  return { world, ...(await openParty(world, NUMBER_A, bill)) };
}

/** Nothing waits for an answer and nothing was sent: a fresh 1 finds nothing to confirm. */
async function expectNothingDrafted(call: OnCall): Promise<void> {
  const { world, cashier, caller } = call;
  const bill = billNow(world, cashier);
  await hearUntilSilent(world, caller);
  expect(caller.heard()).toEqual([]);
  expect(await caller.press('1'), 'no draft waits for a 1').toEqual([NOTHING_HERE]);
  await hearUntilSilent(world, caller);
  expect(caller.heard()).toEqual([]);
  expect(cashier.cards()).toEqual([]);
  expect(billNow(world, cashier)).toEqual(bill);
  expectWordsKept(call);
}

/** The worst answer to any of these words: one more filter coffee, which nobody asked for. */
const addsFilterCoffee = aboutStoreItem('filter coffee', (ref) => ({
  kind: 'addDraft',
  ref,
  quantity: 1,
}));

const addsTwoFilterCoffees = aboutStoreItem('filter coffee', (ref) => ({
  kind: 'addDraft',
  ref,
  quantity: 2,
}));

describe('[T04] a whole call led by speech alone', () => {
  it('[T04] [F04] "Add a filter coffee." and "Yes." lead to one card, the press of the cashier to one line on the bill, and no key was pressed or named', async () => {
    const { world, cashier, caller } = await linkedBySpeech(NUMBER_A);
    const party = { cashier, caller };
    await hearBillOut(world, party);
    expect(await askInWords(world, party, A_FILTER_COFFEE)).toBe(ADD_ONE_FILTER_COFFEE);
    await caller.hearReadbackOut();
    expect(await answer(world, caller, 'Yes.')).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.cards()).toHaveLength(1);
    await hearUntilSilent(world, caller);
    expect(await cashier.approve()).toEqual(APPLIED);
    const { said } = await hearAll(world, party);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^Your bill now shows one packet of filter coffee, /);
    expect(activeLines(world, cashier)).toMatchObject([{ quantity: 1 }]);
    expect(received(world, caller, 'dtmf')).toBe(0);
    expectNoKey(caller.lines());
    expectWordsKept(party);
  });

  it('[T04] [F04] "I need a bag." and "Yes." lead to one card, and the caller hears what the cashier marked', async () => {
    const { world, cashier, caller } = await linkedBySpeech(NUMBER_A);
    const party = { cashier, caller };
    await hearBillOut(world, party);
    const bag = EVERY_TOPIC.find(({ topic }) => topic === 'bag');
    if (bag === undefined) throw new Error('No bag among the topics.');
    await askInWords(world, party, bag);
    await caller.hearReadbackOut();
    expect(await answer(world, caller, 'Yes.')).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.card()).toMatchObject({ kind: 'topic', topic: 'bag' });
    await hearUntilSilent(world, caller);
    expect(await cashier.closeReview()).toEqual(APPLIED);
    expect((await hearAll(world, party)).said).toEqual([DONE_LINE]);
    expect(received(world, caller, 'dtmf')).toBe(0);
    expectNoKey(caller.lines());
    expectWordsKept(party);
  });
});

describe('[T04] which item is to be added', () => {
  const WITHOUT_COFFEE: OpeningBill = [
    { item: ITEMS.tea, quantity: 1 },
    { item: ITEMS.bread, quantity: 1 },
  ];

  it.each([
    { title: 'the model leaves it open', answers: byItsWords },
    { title: 'the model picks one of them by itself', answers: addsFilterCoffee },
  ])(
    '[T04] "Add a coffee." fits two items of the store and none on the bill: the caller is asked which, and nothing is drafted, when $title',
    async ({ answers }) => {
      const call = await onCall(WITHOUT_COFFEE);
      const { world, caller } = call;
      world.model.whenAsked('Add a coffee.', answers);
      const heard = await caller.say('Add a coffee.');
      expect(heard).toHaveLength(1);
      expect(heard[0]).toMatch(
        /^Which coffee do you mean: (?:instant coffee or filter coffee|filter coffee or instant coffee)\?$/,
      );
      await expectNothingDrafted(call);
    },
  );

  it('[T04] the answer "the filter coffee" to that question leads to the readback of it', async () => {
    const call = await onCall(WITHOUT_COFFEE);
    const { world, caller, cashier } = call;
    world.model.whenAsked('Add a coffee.', byItsWords);
    expect(await caller.say('Add a coffee.')).toEqual([
      expect.stringMatching(/^Which coffee do you mean: /),
    ]);
    await hearUntilSilent(world, caller);
    world.model.whenAsked('Add the filter coffee.', byItsWords);
    expect(await caller.say('Add the filter coffee.')).toEqual([ADD_ONE_FILTER_COFFEE]);
    expect(cashier.cards()).toEqual([]);
  });

  /** The caller asked for a coffee, was asked which, and heard the question out. */
  async function askedWhich(): Promise<OnCall> {
    const call = await onCall(WITHOUT_COFFEE);
    const { world, caller } = call;
    world.model.whenAsked('Add a coffee.', byItsWords);
    expect(await caller.say('Add a coffee.')).toEqual([
      expect.stringMatching(/^Which coffee do you mean: /),
    ]);
    await hearUntilSilent(world, caller);
    return call;
  }

  it.each([
    {
      words: 'The filter one.',
      answers: addsFilterCoffee,
      card: A_FILTER_COFFEE.card,
      says: A_FILTER_COFFEE.names,
    },
    {
      words: 'Filter coffee.',
      answers: addsFilterCoffee,
      card: A_FILTER_COFFEE.card,
      says: A_FILTER_COFFEE.names,
    },
    {
      words: 'Filter coffee, two of them.',
      answers: addsTwoFilterCoffees,
      card: TWO_FILTER_COFFEES.card,
      says: TWO_FILTER_COFFEES.names,
    },
    {
      words: "I'll take the filter one.",
      answers: byItsWords,
      card: A_FILTER_COFFEE.card,
      says: A_FILTER_COFFEE.names,
    },
  ])(
    '[T04] "$words" answers which coffee, and the model proposes the addition: it is read back, and only the 1 after that sends one card',
    async ({ words, answers, card, says }) => {
      const call = await askedWhich();
      const { world, caller, cashier } = call;
      world.model.whenAsked(words, answers);
      expect(await caller.say(words)).toEqual([expect.stringMatching(says)]);
      expect(cashier.cards()).toEqual([]);
      await caller.hearReadbackOut();
      expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
      expect(cashier.cards()).toHaveLength(1);
      expect(cashier.card()).toMatchObject(card);
      expectWordsKept(call);
    },
  );

  it.each(['The filter one.', 'Filter coffee.', 'Yes, the filter one.'])(
    '[T04] "%s" to which coffee, with no request in the reply of the model: the caller is asked to say it again, and nothing is drafted',
    async (words) => {
      const call = await askedWhich();
      const { world, caller } = call;
      world.model.whenAsked(words, plainAnswer({ kind: 'clarify' }));
      expect(await caller.say(words)).toEqual(["Sorry, I didn't catch that. Please say it again."]);
      await expectNothingDrafted(call);
    },
  );

  it('[T04] "Add a coffee." with the instant coffee on the bill and the filter coffee only in the store: the caller is asked which, and nothing is drafted', async () => {
    const call = await onCall();
    const { world, caller } = call;
    world.model.whenAsked('Add a coffee.', byItsWords);
    expect(await caller.say('Add a coffee.')).toEqual([
      expect.stringMatching(
        /^Which coffee do you mean: (?:instant coffee or filter coffee|filter coffee or instant coffee)\?$/,
      ),
    ]);
    await expectNothingDrafted(call);
  });

  it('[T04] "Neither." to which coffee drafts nothing', async () => {
    const call = await askedWhich();
    const { world, caller } = call;
    world.model.whenAsked('Neither.', byItsWords);
    expect(await caller.say('Neither.')).not.toEqual([]);
    await expectNothingDrafted(call);
  });

  it('[T04] "One more tea." with tea on the bill stays a change of that line to two, not an addition', async () => {
    const { world, cashier, caller } = await onCall();
    world.model.whenAsked('One more tea.', byItsWords);
    expect(await caller.say('One more tea.')).toEqual([
      `Tea, 250 g box. Ask the cashier to change one box to two?${HOW_TO_ANSWER}`,
    ]);
    await caller.hearReadbackOut();
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.card()).toMatchObject({
      kind: 'setQuantity',
      itemName: 'Tea',
      existingQuantity: 1,
      requestedQuantity: 2,
    });
  });

  it('[T04] the same when the model calls it an addition: the bill decides', async () => {
    const { world, caller } = await onCall();
    world.model.whenAsked(
      'One more tea.',
      aboutStoreItem('tea', (ref) => ({ kind: 'addDraft', ref, quantity: 1 })),
    );
    expect(await caller.say('One more tea.')).toEqual([
      `Tea, 250 g box. Ask the cashier to change one box to two?${HOW_TO_ANSWER}`,
    ]);
  });

  it.each([
    ['Add oat milk.', byItsWords],
    ['Do you have oat milk?', byItsWords],
  ])(
    '[T04] "%s" is about an item in neither list: the question is about an item that the store does not list, and names none',
    async (words, answers) => {
      const call = await onCall();
      const { world, caller, cashier } = call;
      world.model.whenAsked(words, answers);
      const heard = await caller.say(words);
      expect(heard).toHaveLength(1);
      expect(heard[0]).toMatch(
        /^Ask the cashier .*\bitem\b.*\bnot\b.*\? Please say yes to send it/i,
      );
      expect(heard[0]).not.toMatch(/\b(?:oat|milk|coffee|tea|rice|bread)\b/i);
      await caller.hearReadbackOut();
      expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
      expect(cashier.card()).toMatchObject({ kind: 'topic', topic: 'itemNotInStore' });
      expectWordsKept(call);
    },
  );

  it('[T04] an item that the model made up is never added', async () => {
    const call = await onCall();
    const { world, caller } = call;
    world.model.whenAsked(
      'Add oat milk.',
      inventedItemAnswer((ref: IntentRef): Intent => ({ kind: 'addDraft', ref, quantity: 1 })),
    );
    const heard = (await caller.say('Add oat milk.')).join(' ');
    expect(heard).not.toMatch(/Ask the cashier to add/);
    await expectNothingDrafted(call);
  });
});

describe("[T04] the check that the caller's words are kept from the cashier", () => {
  it('[T04] lets the name of an item pass as the list has it, and finds the words of the caller in any other form', () => {
    const card = (text: string) => [
      { type: 'card', card: { itemName: 'Filter coffee', note: text } },
    ];
    expect(wordsPassedOn(card('Add 1 to the bill'), 'Filter coffee.')).toEqual([]);
    for (const text of ['Filter coffee.', 'filter coffee', 'The shopper said: Filter coffee']) {
      expect(wordsPassedOn(card(text), 'Filter coffee.'), text).toEqual([text]);
    }
    expect(wordsPassedOn(card('the FILTER one, please'), 'The filter one.')).toEqual([
      'the FILTER one, please',
    ]);
  });
});

describe('[T04] words that ask for nothing to be added', () => {
  it.each([
    'Did you add the filter coffee?',
    'Was the filter coffee added?',
    "Don't add filter coffee.",
    'Do not add a filter coffee.',
    "I don't want a filter coffee.",
    'They added a filter coffee.',
  ])('[T04] "%s" is no request, even when the model proposes one', async (words) => {
    const call = await onCall();
    const { world, caller } = call;
    world.model.whenAsked(words, addsFilterCoffee);
    const heard = (await caller.say(words)).join(' ');
    expect(heard).not.toBe('');
    expect(heard).not.toMatch(/Ask the cashier to add/);
    await expectNothingDrafted(call);
  });
});

describe('[T04] how many are to be added', () => {
  const WITHOUT_RICE: OpeningBill = [{ item: ITEMS.tea, quantity: 1 }];

  it('[T04] "Add 150 bags of rice." is refused with the limit, and nothing is drafted', async () => {
    const call = await onCall(WITHOUT_RICE);
    const { world, caller } = call;
    world.model.whenAsked('Add 150 bags of rice.', byItsWords);
    const heard = await caller.say('Add 150 bags of rice.');
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatch(/\bone to ninety-nine\b.*\bNothing was sent\.$/);
    await expectNothingDrafted(call);
  });

  it('[T04] "Add a hundred filter coffees." is not read back with another number when the model proposes one', async () => {
    const call = await onCall();
    const { world, caller } = call;
    world.model.whenAsked(
      'Add a hundred filter coffees.',
      aboutStoreItem('filter coffee', (ref) => ({ kind: 'addDraft', ref, quantity: 99 })),
    );
    expect((await caller.say('Add a hundred filter coffees.')).join(' ')).not.toMatch(
      /Ask the cashier to add/,
    );
    await expectNothingDrafted(call);
  });
});

describe('[T04] several requests in one sentence', () => {
  it('[T04] "I need a bag, a receipt and help with packing.": the bag is read back, and the receipt and the packing are each named', async () => {
    const call = await onCall();
    const { world, cashier, caller } = call;
    const words = 'I need a bag, a receipt and help with packing.';
    world.model.whenAsked(words, byItsWords);
    const heard = await caller.say(words);
    expect(heard).toHaveLength(2);
    const [left = '', question = ''] = heard;
    expect(left).toMatch(/^I take one request at a time\. Please ask again afterwards about /);
    expect(left).toMatch(/\breceipt\b/);
    expect(left).toMatch(/\b(?:pack|carry)/);
    expect(left).not.toMatch(/\brice\b/);
    expect(question).toMatch(/^Ask the cashier\b.*\bbag\b/);
    expect(cashier.cards()).toEqual([]);
  });

  it('[T04] "Add a filter coffee, and I need a bag.": the first is read back, the other is named, and each gets a yes of its own', async () => {
    const call = await onCall();
    const { world, cashier, caller } = call;
    const words = 'Add a filter coffee, and I need a bag.';
    world.model.whenAsked(words, byItsWords);
    const heard = await caller.say(words);
    expect(heard).toHaveLength(2);
    expect(heard[0]).toMatch(
      /^I take one request at a time\. Please ask again afterwards about .*\b(?:bag|cashier)\b.*\.$/,
    );
    expect(heard[1]).toBe(ADD_ONE_FILTER_COFFEE);
    expect(cashier.cards()).toEqual([]);
    await caller.hearReadbackOut();
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.cards(), 'the bag was not sent with it').toHaveLength(1);
    await hearUntilSilent(world, caller);
    expect(await cashier.approve()).toEqual(APPLIED);
    expect((await hearAll(world, call)).said).toHaveLength(1);
    expect(cashier.cards(), 'the bag waits to be asked for again').toHaveLength(1);
    const bag = EVERY_TOPIC.find(({ topic }) => topic === 'bag');
    if (bag === undefined) throw new Error('No bag among the topics.');
    await askInWords(world, call, bag);
    await caller.hearReadbackOut();
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.cards()).toHaveLength(2);
    expectWordsKept(call);
  });
});
