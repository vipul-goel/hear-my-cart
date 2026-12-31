import { describe, expect, it } from 'vitest';

import {
  expectChoices,
  expectNoKey,
  hearOutTogether,
  received,
  speak,
} from '../staffed/spoken-support.js';
import {
  ITEMS,
  NUMBER_A,
  NUMBER_B,
  ONE_COFFEE,
  SAMPLE,
  SENDING,
  askInDemo,
  billNowShows,
  expectQuietEnd,
  expectClosingWords,
  openShop,
  plainAnswer,
  reviewTotal,
  totalLine,
  untilScanned,
  withdrawOffer,
  type Caller,
  type WatchedDemo,
} from './helpers/index.js';
import { RECEIPT, demoBySpeech, demoWithRequest, reviewsOf } from './spoken-support.js';

/*
 * A demo that is started and finished by speech (docs/TEST_PLAN.md, T02; docs/FEATURES.md, F01 and
 * F06 "Solo mode"). "I'm finished" does what 8 does: it marks the checkout ready when no request is
 * open, and never otherwise.
 */

const TOTAL_QUESTION = 'What is my total?';
const NINE_HUNDRED = 90_000;
/** What a caller says when done. The second is no fixed command: the language model reads it. */
const FINISHED = ["I'm finished", "I'm finished.", 'nothing else, thank you'] as const;

const quantityOf = (demo: WatchedDemo): number | undefined =>
  demo.bill()?.lines.find(({ sku }) => sku === ITEMS.coffee.sku)?.quantity;

/** No line gives a review total or says that the basket is ready. */
function expectNotReady(demo: WatchedDemo, lines: readonly string[]): void {
  expect(demo.bill()?.state).toBe('SCANNING');
  expect(lines.length, 'the caller gets an answer').toBeGreaterThan(0);
  expect(lines.join(' ')).not.toMatch(/marked ready/i);
}

describe('[T02] a demo started by speech', () => {
  it.each(['the demo', 'The demo.', 'demo', 'Demo, please.', 'try the demo'])(
    '[T02][F01] "%s" at the welcome starts a fresh demo, which is scanned to 114000 paise, with no key pressed and no question to the model',
    async (words) => {
      const shop = await openShop();
      const { world } = shop;
      const caller = await demoBySpeech(shop, NUMBER_A, words);
      const demo = shop.demoOf(caller);
      expect(shop.demos()).toHaveLength(1);
      expect(demo.bill()).toMatchObject({ state: 'SCANNING', totalPaise: SAMPLE });
      expect(demo.cards).toEqual([]);
      expect(received(world, caller, 'dtmf')).toBe(0);
      expect(world.model.asked()).toEqual([]);

      world.model.whenAsked(TOTAL_QUESTION, plainAnswer({ kind: 'query', field: 'total' }));
      expect(await speak(world, caller, TOTAL_QUESTION)).toEqual([totalLine(SAMPLE)]);
    },
  );

  it('[T02][F01] two callers say "the demo" at the same moment: each has a demo of their own, scanned to 114000 paise, and a change and an end in one leave the other as it was', async () => {
    const shop = await openShop();
    const { world } = shop;
    const a = await world.dial(NUMBER_A);
    const b = await world.dial(NUMBER_B);
    await hearOutTogether(world, [a, b]);
    for (const caller of [a, b]) expect(caller.heard()).toEqual([]);
    for (const caller of [a, b]) caller.relay.say('the demo');
    await world.settle();
    for (const caller of [a, b]) expect(caller.heard()).toHaveLength(1);
    await hearOutTogether(world, [a, b]);
    const [demoA, demoB] = [shop.demoOf(a), shop.demoOf(b)];
    for (const caller of [a, b]) await untilScanned(shop, caller);
    for (const demo of [demoA, demoB]) expect(demo.bill()?.totalPaise).toBe(SAMPLE);
    expect(demoA.bill()?.id).not.toBe(demoB.bill()?.id);
    const untouched = JSON.stringify(demoB.bill());

    await askInDemo(world, a, ONE_COFFEE);
    await a.hearReadbackOut();
    expect((await a.press('1'))[0]).toBe(SENDING);
    await a.hearEverythingOut();
    await a.press('9');
    await a.hearEverythingOut();
    a.heard();
    expect(demoA.bill()?.totalPaise).toBe(NINE_HUNDRED);
    expect(JSON.stringify(demoB.bill()), 'the other bill').toBe(untouched);
    expect(demoB.cards).toEqual([]);
    expect(demoB.actions).toEqual([]);
    expect(b.heard(), 'nothing was said to the other caller').toEqual([]);

    await speak(world, a, "I'm finished");
    expect(demoA.bill()?.state).toBe('READY');
    expect(JSON.stringify(demoB.bill())).toBe(untouched);
    await a.hangUp();
    world.model.whenAsked(TOTAL_QUESTION, plainAnswer({ kind: 'query', field: 'total' }));
    expect(await speak(world, b, TOTAL_QUESTION)).toEqual([totalLine(SAMPLE)]);
  });

  it.each(['the demolition', 'I would not like the demo', 'my son tried the demo yesterday'])(
    '[T02][F01] "%s" starts no demo: the two choices are said again, with no key',
    async (words) => {
      const shop = await openShop();
      const caller = await shop.world.dial(NUMBER_A);
      await caller.hearEverythingOut();
      const lines = await speak(shop.world, caller, words);
      expectChoices(lines);
      expectNoKey(lines);
      expect(shop.demos()).toEqual([]);
      expect(shop.simulatedCashiers()).toBe(0);
    },
  );
});

/** Says that they are finished. The model reads the sentences that are no fixed command. */
async function sayFinished(
  shop: Awaited<ReturnType<typeof openShop>>,
  caller: Caller,
  words: string,
): Promise<string[]> {
  shop.world.model.whenAsked(words, plainAnswer({ kind: 'finish' }));
  return speak(shop.world, caller, words);
}

describe('[T02] a demo finished by speech', () => {
  it.each(FINISHED)(
    '[T02][F06] "%s" with no request open marks the checkout ready and says the review total, and the call ends after the quiet, as after 8',
    async (words) => {
      const shop = await openShop();
      const caller = await demoBySpeech(shop, NUMBER_A);
      const demo = shop.demoOf(caller);
      const line = reviewTotal(SAMPLE);
      expect(await sayFinished(shop, caller, words)).toEqual([line]);
      expect(demo.bill()).toMatchObject({ state: 'READY', totalPaise: SAMPLE });
      await expectQuietEnd(shop.world, caller, line);
      await expectClosingWords(shop.world, caller);
    },
  );

  it.each(FINISHED)(
    '[T02][F06] "%s" while a request is open marks nothing ready, as 8 does; the request is still reviewed, once, and after its outcome the same words give the review total of the changed bill',
    async (words) => {
      const shop = await openShop();
      const { caller, demo, ear } = await demoWithRequest(shop, NUMBER_A);
      const lines = await sayFinished(shop, caller, words);
      expectNotReady(demo, lines);
      ear.note(lines);
      await ear.until(() => reviewsOf(demo) > 0, 35_000, 'the review');
      await ear.until(
        () => ear.find(/\byour bill now shows one packet\b/i) !== null,
        10_000,
        'the outcome',
      );
      await ear.pass(15_000);
      expect(reviewsOf(demo)).toBe(1);
      expect(demo.bill()).toMatchObject({ state: 'SCANNING', totalPaise: NINE_HUNDRED });
      expect(quantityOf(demo)).toBe(1);

      expect(await sayFinished(shop, caller, words)).toEqual([reviewTotal(NINE_HUNDRED)]);
      expect(demo.bill()?.state).toBe('READY');
    },
  );

  it.each(FINISHED)(
    '[T02][T06][F06] "%s" while a request that was read back waits for its key ends nothing and sends nothing',
    async (words) => {
      const shop = await openShop();
      const caller = await demoBySpeech(shop, NUMBER_A);
      const demo = shop.demoOf(caller);
      const bill = JSON.stringify(demo.bill());
      await askInDemo(shop.world, caller, ONE_COFFEE);
      await caller.hearReadbackOut();
      const lines = await sayFinished(shop, caller, words);
      expectNotReady(demo, lines);
      expect(demo.cards, 'nothing was sent').toEqual([]);
      expect(demo.actions).toEqual([]);
      expect(JSON.stringify(demo.bill())).toBe(bill);
      expect(caller.ended()).toBe(false);
    },
  );

  it.each(FINISHED)(
    '[T02][T06][F06] "%s" while an offer to withdraw waits for its key ends nothing and withdraws nothing',
    async (words) => {
      const shop = await openShop();
      const { caller, demo } = await demoWithRequest(shop, NUMBER_A);
      await caller.hearOut();
      const offer = await caller.press('6');
      expect(offer.at(-1)).toBe(withdrawOffer('instant coffee'));
      await caller.hearReadbackOut();
      const lines = await sayFinished(shop, caller, words);
      expectNotReady(demo, lines);
      expect(demo.cards.at(-1)?.status, 'still open').toBe('DELIVERED');
      expect(reviewsOf(demo)).toBe(0);
      expect(caller.ended()).toBe(false);
    },
  );

  it('[T02][F06] what to do next after a resolved request names no key and invites "I\'m finished", which then ends the checkout', async () => {
    const shop = await openShop();
    const { world } = shop;
    const { caller, ear } = await demoWithRequest(shop, NUMBER_A);
    ear.note(await caller.press('9'));
    await ear.pass(20_000);
    const lines = ear.text().filter((line) => !RECEIPT.test(line));
    const said = lines.join(' ');
    expect(said).toContain(billNowShows('one packet', NINE_HUNDRED));
    expect(said).toMatch(/\bfinished\b/i);
    expect(said, 'a bare yes or no would answer nothing').not.toContain('?');
    expectNoKey(lines);
    expect(await speak(world, caller, "I'm finished")).toEqual([reviewTotal(NINE_HUNDRED)]);
    expect(world.model.asked(), 'only the request went to the model').toEqual([ONE_COFFEE.words]);
  });
});
