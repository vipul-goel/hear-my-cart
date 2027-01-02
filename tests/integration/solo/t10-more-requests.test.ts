import { describe, expect, it } from 'vitest';

import {
  ADD_ONE_FILTER_COFFEE,
  A_FILTER_COFFEE,
  CLAIMS,
  EVERY_TOPIC,
  HOW_TO_ANSWER,
  byItsWords,
  type InWords,
} from '../staffed/more-requests-call-support.js';
import { expectNoKey, received } from '../staffed/spoken-support.js';
import { answer, speakUp } from '../staffed/t06-spoken-support.js';
import {
  ASK_ANOTHER,
  NUMBER_A,
  RECEIVED,
  SAMPLE,
  SENDING,
  expectClosingWords,
  expectQuietEnd,
  expectTotal,
  openShop,
  pressUntilSilent,
  startDemo,
  type Caller,
  type Shop,
  type WatchedDemo,
  type World,
} from './helpers/index.js';
import { Listener, demoBySpeech } from './spoken-support.js';

/*
 * Whole solo demos with the two kinds of request that a caller makes in their own words: an item of
 * the store to be added, and the help of the cashier (docs/TEST_PLAN.md, T10; docs/FEATURES.md, F06
 * "Solo mode"). The simulated cashier approves a valid addition. It marks a request for help as seen,
 * and the call says that in a demo nobody acts on it.
 */

const SEEN = 'The simulated cashier has seen your request. In this demo nobody acts on it.';
/** The review comes by itself within this long. */
const REVIEW_WITHIN_MS = 35_000;

interface Demo {
  readonly shop: Shop;
  readonly world: World;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
}

/** The bill of the demo: what is on it, how many of each, and the total. */
function billOf(demo: WatchedDemo) {
  const bill = demo.bill();
  return {
    lines: bill?.lines.map(({ sku, quantity, discountPaise }) => [sku, quantity, discountPaise]),
    total: bill?.totalPaise,
  };
}

/** No card of the demo holds a sentence of the caller. */
function expectWordsKept({ caller, demo }: Demo): void {
  const cards = JSON.stringify(demo.cards).toLowerCase();
  for (const words of caller.spoken()) {
    const bare = words.toLowerCase().replace(/[.?!]+$/u, '');
    if (bare.includes(' ')) expect(cards, `"${words}" on a card`).not.toContain(bare);
  }
}

/** Asked for with the keys for the answers: sent, received, and still to be reviewed. */
async function sentInDemo(asked: InWords): Promise<Demo> {
  const shop = await openShop();
  const { world } = shop;
  const caller = await startDemo(shop, NUMBER_A);
  const demo = shop.demoOf(caller);
  world.model.whenAsked(asked.words, byItsWords);
  const heard = await caller.say(asked.words);
  expect(heard).toHaveLength(1);
  expect(heard[0]).toMatch(asked.names);
  expect(heard[0]?.endsWith(`?${HOW_TO_ANSWER}`)).toBe(true);
  await caller.hearReadbackOut();
  expect(demo.cards, 'a readback sends nothing').toEqual([]);
  expect(await caller.press('1')).toEqual([SENDING]);
  await caller.hearEverythingOut();
  expect(caller.heard()).toEqual([RECEIVED]);
  expect(demo.cards.at(-1)).toMatchObject(asked.card);
  return { shop, world, caller, demo };
}

describe('[T10] a whole demo by voice with each kind', () => {
  it('[T10][F06] "Add a filter coffee." and a yes: the simulated cashier approves it by itself, the bill shows it once, the outcome gives the item, its price and the new total, and the demo ends with that total', async () => {
    const shop = await openShop();
    const { world } = shop;
    const caller = await demoBySpeech(shop, NUMBER_A);
    const demo = shop.demoOf(caller);
    world.model.whenAsked(A_FILTER_COFFEE.words, byItsWords);
    expect(await speakUp(world, caller, A_FILTER_COFFEE.words)).toEqual([ADD_ONE_FILTER_COFFEE]);
    await caller.hearReadbackOut();
    expect(demo.cards, 'a readback sends nothing').toEqual([]);
    expect(await answer(world, caller, 'Yes.')).toEqual([SENDING]);
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([RECEIVED]);
    caller.read();

    const ear = new Listener(world, caller);
    await ear.until(() => ear.text().includes(ASK_ANOTHER), REVIEW_WITHIN_MS, 'the outcome');
    await ear.pass(3_000);
    expect(ear.text()).toEqual([
      expect.stringMatching(
        /^Your bill now shows one packet of filter coffee, two hundred sixty rupees\. Your (?:total is now|current total is) one thousand four hundred rupees\.$/,
      ),
      ASK_ANOTHER,
    ]);
    expect(
      caller.read().filter((line) => /filter coffee/i.test(line)),
      'the item is not read a second time',
    ).toEqual([]);
    expect(demo.cards.at(-1)).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(demo.actions.filter((action) => action === 'ApplyRequest')).toHaveLength(1);
    expect(billOf(demo).lines?.filter(([sku]) => sku === 'COF-F')).toEqual([['COF-F', 1, 0]]);

    const review = await speakUp(world, caller, "I'm finished.");
    expect(review).toHaveLength(1);
    expect(review[0]).toMatch(
      /^Your basket is marked ready\b.*\bone thousand four hundred rupees\b/,
    );
    expect(demo.bill()).toMatchObject({ state: 'READY', totalPaise: 140_000 });
    await expectQuietEnd(world, caller, review[0] ?? '');
    await expectClosingWords(world, caller);
    expect(received(world, caller, 'dtmf'), 'keys pressed').toBe(0);
    expectNoKey(caller.lines());
    expectWordsKept({ shop, world, caller, demo });
  });

  it('[T10][F06] "I need a bag." and a yes: the simulated cashier marks it as seen, the caller hears that nobody acts on it, and the bill at the end is the sample', async () => {
    const shop = await openShop();
    const { world } = shop;
    const caller = await demoBySpeech(shop, NUMBER_A);
    const demo = shop.demoOf(caller);
    const before = billOf(demo);
    world.model.whenAsked('I need a bag.', byItsWords);
    expect(await speakUp(world, caller, 'I need a bag.')).toEqual([
      expect.stringMatching(/^Ask the cashier\b.*\bbag\b.*\? Please say yes to send it/),
    ]);
    await caller.hearReadbackOut();
    expect(await answer(world, caller, 'Yes.')).toEqual([SENDING]);
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([RECEIVED]);

    const ear = new Listener(world, caller);
    await ear.until(() => ear.text().includes(ASK_ANOTHER), REVIEW_WITHIN_MS, 'the outcome');
    await ear.pass(3_000);
    expect(ear.text()).toEqual([SEEN, ASK_ANOTHER]);
    expect(demo.cards.at(-1)?.status).toBe('REVIEWED_NO_CHANGE');
    expect(billOf(demo)).toEqual(before);

    const review = await speakUp(world, caller, "I'm finished.");
    expect(review).toHaveLength(1);
    expect(review[0]).toContain('one thousand one hundred forty rupees');
    expect(demo.bill()).toMatchObject({ state: 'READY', totalPaise: SAMPLE });
    await expectQuietEnd(world, caller, review[0] ?? '');
    await expectClosingWords(world, caller);
    expect(received(world, caller, 'dtmf'), 'keys pressed').toBe(0);
    expectNoKey(caller.lines());
    expectWordsKept({ shop, world, caller, demo });
  });
});

describe('[T10] the help of the cashier in a demo', () => {
  it.each(EVERY_TOPIC)(
    '[T10][F06] "$words": seen, said as seen and as acted on by nobody, and the bill is the same before and after',
    async (asked) => {
      const on = await sentInDemo(asked);
      const { world, caller, demo } = on;
      const before = billOf(demo);
      const said = await pressUntilSilent(world, caller, '9');
      expect(said).toEqual([SEEN, ASK_ANOTHER]);
      expect(said.join(' ')).not.toMatch(CLAIMS);
      expect(demo.cards.at(-1)?.status).toBe('REVIEWED_NO_CHANGE');
      expect(demo.actions).not.toContain('ApplyRequest');
      expect(billOf(demo)).toEqual(before);
      await expectTotal(caller, SAMPLE);
      expectWordsKept(on);
    },
  );

  it.each([A_FILTER_COFFEE, ...EVERY_TOPIC.filter(({ topic }) => topic === 'bag')])(
    '[T10][F06] "$words" withdrawn before the review: said as withdrawn, with the bill as it was',
    async (asked) => {
      const on = await sentInDemo(asked);
      const { world, caller, demo } = on;
      const before = billOf(demo);
      const offered = await caller.press('6');
      expect(offered[0]).toBe(RECEIVED);
      expect(offered.at(-1)).toMatch(/\? Please say yes to withdraw it, or no to keep it\.$/);
      await caller.hearReadbackOut();
      const said = await pressUntilSilent(world, caller, '1');
      expect(said[0]).toMatch(/\bwithdr(?:ew|awn)\b/i);
      expect(said.join(' ')).not.toContain(SEEN);
      expect(demo.cards.at(-1)?.status).toBe('WITHDRAWN');
      expect(billOf(demo)).toEqual(before);
      await expectTotal(caller, SAMPLE);
    },
  );
});
