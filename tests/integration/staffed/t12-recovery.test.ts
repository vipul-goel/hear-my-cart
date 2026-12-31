import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  COFFEE_READBACK,
  ITEMS,
  NOTHING_HERE,
  NO_BREAD,
  NO_REQUEST_SENT,
  ONE_COFFEE,
  ON_SCREEN,
  RECOVERY_PROMPT,
  RECOVERY_PROMPT_WITH_KEYS,
  SENDING,
  SPEECH_PAUSED,
  SPEECH_RESUMED,
  aboutItem,
  askAndSend,
  askFor,
  billNowShows,
  expectOutcomeOnce,
  expectUntouched,
  inventedItemAnswer,
  markLane,
  menuActions,
  menuOpened,
  openTwoLanes,
  plainAnswer,
  unreachableAnswer,
  type LaneMark,
  type ModelAnswer,
  type Party,
  type World,
} from './helpers/index.js';

/*
 * Recovery without the language model over whole calls (docs/TEST_PLAN.md, T12; docs/FEATURES.md,
 * F03, F08 and sections 6.4 and 6.7): an answer cut off, speech paused, the repeat key, and a model
 * that fails while the keypad takes a correction to the register and back. The call of lane B is
 * linked all the while and must hear and show nothing of it.
 */

/* The totals of lane A's bill as the call says them, each written out by hand. */
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_1240 = 'Your current total is one thousand two hundred forty rupees.';
const TOTAL_900 = 'Your current total is nine hundred rupees.';

/** The unit price of the rice. As built. */
const RICE_PRICE = 'The unit price of rice is four hundred rupees, for one bag.';

/** The keypad menu asks for the new quantity. As built. */
const NEW_QUANTITY = 'Enter the new quantity for instant coffee, then press the hash key.';

/** Said once when a question has had no answer for this long (docs/FEATURES.md, section 6.8). */
const ONE_MOMENT = 'One moment.';
const ONE_MOMENT_AFTER_MS = 1_500;

/** 0 on a linked call, and 4 after one change of the bill. As built. */
const HELP =
  'Press 0 to hear these keys again, 3 for the total, 4 for the latest changes, 5 for discounts, 6 for your request status, 7 to repeat the last answer, star to pause speech, or the hash key for the keypad menu.';
const LATEST_CHANGE =
  'Here is the latest change. Instant coffee changed from two packets to one packet.';

interface Checkout {
  readonly world: World;
  readonly a: Party;
  readonly other: LaneMark;
}

/** Two linked lanes; lane B is marked, and nothing of what follows may reach it. */
async function openCheckout(): Promise<Checkout> {
  const { world, a, b } = await openTwoLanes();
  return { world, a, other: markLane(world, b) };
}

/** What is playing is heard out, and nothing follows it. */
async function expectSilence(world: World, { caller }: Party): Promise<void> {
  const { coalesceMs, alertQuietMs } = world.config.timing;
  await caller.hearOut();
  await world.pass(coalesceMs + alertQuietMs);
  expect(caller.heard(), 'nothing more is said').toEqual([]);
}

describe('[T12] an answer that is cut off', () => {
  it('[T12] a price cut off by the next question is not said again: only the new question is answered, from the bill as it now is, and nothing is sent [EC-SPEECH-16]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    world.model.whenAsked(
      'How much is the rice?',
      aboutItem('rice', (ref) => ({ kind: 'query', field: 'unitPrice', ref })),
    );
    world.model.whenAsked('And the total?', plainAnswer({ kind: 'query', field: 'total' }));

    expect(await caller.say('How much is the rice?')).toEqual([RICE_PRICE]);
    expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    expect(caller.playing(), 'the price is still playing').toEqual([RICE_PRICE]);
    expect(await caller.interrupt()).toEqual([]);
    expect(await caller.say('And the total?')).toEqual([TOTAL_900]);
    await expectSilence(world, a);

    expect(cashier.cards()).toEqual([]);
    expect(cashier.bill().totalPaise).toBe(90_000);
    expect(await caller.press('6')).toEqual([NO_REQUEST_SENT]);
    expectUntouched(other, a);
  });
});

describe('[T12] speech paused', () => {
  it('[T12] star drops an unsent request and stops speech from being acted on, while the keys work; star again restores speech [EC-PAUSE-01, EC-PAUSE-02, EC-PAUSE-04, EC-PAUSE-06, EC-PAUSE-08]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    await askFor(world, a, ONE_COFFEE);
    await caller.hearReadbackOut();
    const asked = world.model.asked();

    // A 1 would send it now.
    expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
    await caller.hearReadbackOut();
    expect(await caller.press('1')).toEqual([NOTHING_HERE]);
    await caller.hearOut();
    world.model.whenAsked(NO_BREAD.words, NO_BREAD.answer);
    expect(await caller.say(NO_BREAD.words)).toEqual([]);
    await expectSilence(world, a);
    expect(world.model.asked(), 'speech in pause reaches no model').toEqual(asked);
    expect(await caller.press('3')).toEqual([TOTAL_1140]);
    await caller.hearOut();
    expect(await caller.press('6')).toEqual([NO_REQUEST_SENT]);
    await caller.hearOut();
    expect(cashier.cards()).toEqual([]);

    expect(await caller.press('*')).toEqual([SPEECH_RESUMED]);
    await caller.hearOut();
    expect(await caller.say(NO_BREAD.words)).toEqual([NO_BREAD.readback]);
    expect(world.model.asked()).toEqual([...asked, NO_BREAD.words]);
    expect(cashier.cards()).toEqual([]);
    expectUntouched(other, a);
  });

  it('[T12] a request sent before star is still decided, and its outcome is heard while speech is paused [EC-PAUSE-07]', async () => {
    const { world, a, other } = await openCheckout();
    await askAndSend(world, a, ONE_COFFEE);
    await a.caller.hearOut();
    expect(await a.caller.press('*')).toEqual([SPEECH_PAUSED]);
    await a.caller.hearOut();
    expect(a.cashier.card().status).toBe('DELIVERED');
    expect(await a.cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expectUntouched(other, a);
  });
});

describe('[T12] the repeat key', () => {
  it('[T12] 7 says the total again from the latest bill, not the amount that was said [EC-SPEECH-13]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    expect(await caller.press('3')).toEqual([TOTAL_1140]);
    await expectSilence(world, a);
    await world.pass(20_000);

    expect(await cashier.scan(ITEMS.bread)).toEqual(APPLIED);
    await expectSilence(world, a);
    expect(await caller.press('7')).toEqual([TOTAL_1240]);
    await world.pass(20_000);
    await expectSilence(world, a);
    expect(await cashier.setQuantity(ITEMS.bread, 1)).toEqual(APPLIED);
    expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    await expectSilence(world, a);
    expect(await caller.press('7')).toEqual([TOTAL_900]);
    expectUntouched(other, a);
  });
});

/** This answer, right in everything but for one property more than its kind has. */
function withUnknownProperty(answer: ModelAnswer): ModelAnswer {
  return (context) => {
    const step = answer(context);
    if (step.kind !== 'intent') throw new Error('Only an intent can carry one property more.');
    return { kind: 'raw', value: { ...step.intent, sendNow: true } };
  };
}

describe('[T12] a model that fails', () => {
  it('[T12] at exactly the time limit, and after an answer that does not parse, one with an unknown property and one about an invented item, the caller hears the recovery line alone; the keypad then takes the correction to one card, and after the approval 3 gives the fresh total, with no further question to the model [EC-MODEL-01, EC-MODEL-03, EC-MODEL-04, EC-MODEL-05, EC-PAUSE-12, EC-PAUSE-21]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    const { modelTimeoutMs } = world.config.timing;
    // To these words the right answer opens a readback: only what is wrong with each stops it.
    const { words, answer: right } = ONE_COFFEE;

    // The right answer would take a second too long; the question is given up at the limit.
    world.model.whenAsked(words, (context) => ({
      ...right(context),
      delayMs: modelTimeoutMs + 1_000,
    }));
    expect(await caller.say(words)).toEqual([]);
    await world.pass(ONE_MOMENT_AFTER_MS - 1);
    expect(caller.heard()).toEqual([]);
    await world.pass(1);
    expect(caller.heard()).toEqual([ONE_MOMENT]);
    await world.pass(modelTimeoutMs - ONE_MOMENT_AFTER_MS - 1);
    expect(caller.heard()).toEqual([]);
    await world.pass(1);
    expect(caller.heard()).toEqual([RECOVERY_PROMPT]);
    await expectSilence(world, a);

    const unusable: readonly (readonly [string, ModelAnswer])[] = [
      [
        'does not parse',
        () => ({ kind: 'raw', value: '{"kind":"quantityDraft","absoluteQuantity":' }),
      ],
      ['an unknown property', withUnknownProperty(right)],
      [
        'an invented item',
        inventedItemAnswer((ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 })),
      ],
    ];
    for (const [flaw, answer] of unusable) {
      world.model.whenAsked(words, answer);
      // The second failure in a row and each one after it: the line names the keys.
      expect(await caller.say(words), flaw).toEqual([RECOVERY_PROMPT_WITH_KEYS]);
      await expectSilence(world, a);
    }
    expect(cashier.cards()).toEqual([]);
    const asked = [words, words, words, words];
    expect(world.model.asked()).toEqual(asked);

    const keys = [
      ['#', menuOpened('Instant coffee, two packets')],
      ['1', menuActions('instant coffee')],
      ['1', NEW_QUANTITY],
      ['1#', COFFEE_READBACK],
    ] as const;
    for (const [key, line] of keys) {
      expect(await caller.press(key)).toEqual([line]);
      await caller.hearReadbackOut();
      expect(caller.heard()).toEqual([]);
    }
    expect(cashier.cards(), 'a readback sends nothing').toEqual([]);
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    await caller.hearOut();
    expect(cashier.cards()).toHaveLength(1);
    expect(cashier.card()).toMatchObject({
      status: 'DELIVERED',
      existingQuantity: 2,
      requestedQuantity: 1,
    });

    expect(await cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(await caller.press('3')).toEqual([TOTAL_900]);
    expect(world.model.asked(), 'no question in the keypad part').toEqual(asked);
    expectUntouched(other, a);
  });

  it('[T12] with the model out of reach for every question, each key still gives its answer, from the bill as it is [EC-MODEL-09]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    world.model.whenAsked(ONE_COFFEE.words, unreachableAnswer());
    expect(await caller.say(ONE_COFFEE.words)).toEqual([RECOVERY_PROMPT]);
    await caller.hearOut();
    expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    await expectSilence(world, a);

    const keys = [
      ['0', HELP],
      ['3', TOTAL_900],
      ['4', LATEST_CHANGE],
      [
        '5',
        'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
      ],
      ['6', NO_REQUEST_SENT],
      ['7', NO_REQUEST_SENT],
      ['*', SPEECH_PAUSED],
      ['*', SPEECH_RESUMED],
      ['#', menuOpened('Instant coffee, one packet')],
    ] as const;
    for (const [key, line] of keys) {
      expect(await caller.press(key), `the key ${key}`).toEqual([line]);
      await caller.hearOut();
    }
    expect(world.model.asked()).toEqual([ONE_COFFEE.words]);
    expect(cashier.cards()).toEqual([]);
    expectUntouched(other, a);
  });
});
