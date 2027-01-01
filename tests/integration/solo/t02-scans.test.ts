import { describe, expect, it } from 'vitest';

import basketFixture from '../../../fixtures/basket.json' with { type: 'json' };
import { relayFrame } from '../../support/mock-relay-caller/index.js';
import { speak } from '../staffed/spoken-support.js';
import { SAY_YES_OR_NO } from '../staffed/t06-spoken-support.js';
import {
  ASK_ANOTHER,
  HOW_MANY_COFFEES,
  NOTHING_WAITING,
  NUMBER_A,
  NUMBER_B,
  ONE_COFFEE,
  REQUEST_CANCELLED,
  SAMPLE,
  SCANNED,
  SCANS_FIRST,
  aboutItem,
  billNowShows,
  expectClosingWords,
  expectDemoStarted,
  expectOnlyScanned,
  expectQuietEnd,
  menuOpened,
  openShop,
  plainAnswer,
  pressUntilSilent,
  reviewTotal,
  scriptCoffeeQuestion,
  sendInDemo,
  totalLine,
  untilOfferRead,
  untilReviewTotal,
  untilScanned,
  type Caller,
  type Shop,
  type SpokenRequest,
  type WatchedDemo,
  type World,
} from './helpers/index.js';

/*
 * The scans of a solo demo on whole calls (docs/TEST_PLAN.md, T02; docs/FEATURES.md, F06 "Solo
 * mode"): the bill starts empty, and the simulated cashier scans the items of the sample one by one,
 * instant coffee twice. It waits while an item is read to the caller, and while the caller speaks, is
 * answered, has a question to say yes or no to, or has a request open. A staffed call has no such
 * cashier.
 *
 * The time moves only where a test moves it, and a line is over only when it was heard out.
 */

/** The moment between the end of the last thing said and the next scan. */
const MOMENT_MS = 1_000;
const STEP_MS = 100;
/** Longer than any scan waits for a caller who is quiet. */
const LONG_MS = 30_000;
/** The total after each scan, in paise. */
const TOTALS = [24_000, 64_000, 88_000, 98_000, SAMPLE] as const;

const TOTAL = 'What is my total?';

/** On a bill with one packet of instant coffee: the coffee removed. */
const NO_COFFEE: SpokenRequest = {
  words: 'Ask them to remove the instant coffee.',
  answer: aboutItem('instant coffee', (ref) => ({ kind: 'removeDraft', ref })),
  readback:
    'Instant coffee, 200 g packet. The bill shows one packet. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
};

interface Demo {
  readonly shop: Shop;
  readonly world: World;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
}

/** A demo that began just now. Its bill can be read and is empty, and its first line was heard out. */
async function begin(shop: Shop, number: string = NUMBER_A): Promise<Demo> {
  const { world } = shop;
  const caller = await world.dial(number);
  await caller.hearEverythingOut();
  expectDemoStarted(await caller.press('1'));
  const demo = shop.demoOf(caller);
  expect(demo.bill()).toMatchObject({
    mode: 'solo',
    state: 'SCANNING',
    lines: [],
    totalPaise: 0,
  });
  await caller.hearEverythingOut();
  expect(demo.scans, 'nothing is scanned while the first line is said').toEqual([]);
  return { shop, world, caller, demo };
}

/**
 * The caller stays quiet until so many items were scanned, and hears each of them read. Gives how
 * long the last scan came after the end of the last thing said.
 */
async function quietUntil({ world, caller, demo }: Demo, count: number): Promise<number> {
  let quiet = 0;
  while (demo.scans.length < count) {
    if (quiet > LONG_MS) throw new Error(`Only ${String(demo.scans.length)} items were scanned.`);
    if (caller.playing().length > 0) {
      const scans = demo.scans.length;
      await caller.hearOut();
      expect(demo.scans, 'nothing is scanned while an item is read').toHaveLength(scans);
      quiet = 0;
    } else {
      await world.pass(STEP_MS);
      quiet += STEP_MS;
    }
  }
  expect(demo.scans, 'one at a time').toHaveLength(count);
  expect(demo.bill()?.totalPaise).toBe(TOTALS[count - 1]);
  return quiet;
}

/** So much time passes, and nothing is scanned in it. */
async function expectNoScanFor({ world, demo }: Demo, ms: number): Promise<void> {
  const before = demo.scans.length;
  await world.pass(ms);
  expect(demo.scans, 'nothing more is scanned').toHaveLength(before);
}

describe('[T02] the scans of a solo demo', () => {
  it('[T02][F06] with a caller who does nothing, five items come one by one, each a moment after the one before was read, until the bill is the sample at 114000 paise; its total is read, and nothing is scanned or said after that', async () => {
    const on = await begin(await openShop());
    const { world, caller, demo } = on;
    for (let count = 1; count <= SCANNED.length; count += 1) {
      const waited = await quietUntil(on, count);
      expect(waited, 'after the moment, and promptly').toBeGreaterThanOrEqual(MOMENT_MS);
      expect(waited).toBeLessThanOrEqual(MOMENT_MS + 500);
      expectOnlyScanned(demo);
    }
    expect(demo.scans).toEqual(SCANNED);
    const lines = demo.bill()?.lines.map(({ sku, variant, quantity }) => ({
      sku,
      variant,
      quantity,
    }));
    expect(lines).toEqual(basketFixture.sampleLines);

    await untilScanned(on.shop, caller);
    caller.read();
    await expectNoScanFor(on, 2 * LONG_MS);
    expect(demo.bill()).toMatchObject({ state: 'SCANNING', totalPaise: SAMPLE });
    expect([demo.actions, demo.cards], 'nothing but scans').toEqual([[], []]);
    expect(caller.heard(), 'nothing is said by itself').toEqual([]);
    expect(caller.read(), 'nothing is read again').toEqual([]);
    expect(world.model.asked(), 'no model is asked').toEqual([]);
  });

  it('[T02][F06] a question between two scans is answered from the bill as it stands, and the next item comes only a moment after the answer was heard', async () => {
    const on = await begin(await openShop());
    const { world, caller, demo } = on;
    world.model.whenAsked(TOTAL, plainAnswer({ kind: 'query', field: 'total' }));
    await quietUntil(on, 1);
    // The item is read to its end, and the caller asks before the next one.
    await caller.hearOut();
    const answered = await speak(world, caller, TOTAL);
    const scans = demo.scans.length;
    expect(answered).toEqual([totalLine(TOTALS[scans - 1] ?? 0)]);
    await caller.hearOut();
    expect(demo.scans, 'nothing is scanned under the answer').toHaveLength(scans);
    expect(await quietUntil(on, scans + 1)).toBeGreaterThanOrEqual(MOMENT_MS);
    await caller.hearOut();
    // A key is answered in the same way.
    expect(await caller.press('3')).toEqual([totalLine(TOTALS[scans] ?? 0)]);
    await caller.hearOut();
    expect(demo.scans).toHaveLength(scans + 1);
    await untilScanned(on.shop, caller);
  });

  it('[T02][F06] words that take long to work out, after a long sentence: nothing is scanned until they are answered, and the next item comes a moment after the answer was heard (EC-SOLO-27)', async () => {
    const LONG = 'So tell me then, what does all of that come to, with everything that is on it?';
    const SENTENCE_MS = 18_000;
    const WORK_OUT_MS = 8_000;
    const on = await begin(await openShop({ MODEL_TIMEOUT_MS: '9000' }));
    const { world, caller, demo } = on;
    world.model.whenAsked(TOTAL, plainAnswer({ kind: 'query', field: 'total' }));
    world.model.whenAsked(
      LONG,
      plainAnswer({ kind: 'query', field: 'total' }, { delayMs: WORK_OUT_MS }),
    );
    await quietUntil(on, 1);
    await caller.hearOut();
    await speak(world, caller, TOTAL);
    await caller.hearOut();
    const scans = demo.scans.length;
    expect(scans).toBeLessThan(3);

    // One sentence without a pause, of which the platform sends unfinished words all the while.
    caller.relay.sendFrame(relayFrame('callerSpeaking', { state: 'on' }));
    for (let ms = 0; ms < SENTENCE_MS; ms += 2_000) {
      await world.pass(2_000);
      expect(await caller.sayUnfinished('So tell me then')).toEqual([]);
      expect(demo.scans, 'while the caller speaks').toHaveLength(scans);
    }
    caller.relay.sendFrame(relayFrame('callerSpeaking', { state: 'off' }));
    const said = [...(await speak(world, caller, LONG))];
    for (let ms = 0; ms < WORK_OUT_MS; ms += STEP_MS) {
      expect(demo.scans, `${String(ms)} ms after the words`).toHaveLength(scans);
      // What is said meanwhile, such as "One moment.", is heard out: it must not be what holds the scan.
      if (caller.playing().length > 0) {
        const before = world.now();
        await caller.hearOut();
        ms += world.now() - before;
      }
      await world.pass(STEP_MS);
      said.push(...caller.heard());
    }
    expect(said.at(-1), 'the answer').toBe(totalLine(TOTALS[scans - 1] ?? 0));
    expect(demo.scans, 'nothing is scanned before the answer').toHaveLength(scans);
    await caller.hearOut();
    expect(demo.scans, 'nor under it').toHaveLength(scans);
    expect(await quietUntil(on, scans + 1)).toBeGreaterThanOrEqual(MOMENT_MS);
    await untilScanned(on.shop, caller);
    expectOnlyScanned(demo);
  });

  it('[T02][F06] while the keypad menu is open nothing is scanned, and after it is left the scans go on', async () => {
    const on = await begin(await openShop());
    const { caller, demo } = on;
    await quietUntil(on, 1);
    expect(await caller.press('#')).toEqual([menuOpened('Instant coffee, one packet')]);
    await caller.hearOut();
    await expectNoScanFor(on, MOMENT_MS * 5);
    expect(await caller.press('0')).toEqual(['You have left the keypad menu.']);
    await caller.hearOut();
    await untilScanned(on.shop, caller);
    expectOnlyScanned(demo);
  });

  it('[T02][T06][F06] while a request is read back and waits for its yes nothing is scanned, however long that is; a no sends nothing, and the scans go on', async () => {
    const on = await begin(await openShop());
    const { world, caller, demo } = on;
    await quietUntil(on, 3);
    world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    expect(await caller.say(ONE_COFFEE.words)).toEqual([ONE_COFFEE.readback]);
    const scans = demo.scans.length;
    await caller.hearReadbackOut();
    await world.pass(LONG_MS / 2);
    expect(caller.heard(), 'the call asks for an answer').toEqual([SAY_YES_OR_NO]);
    await caller.hearEverythingOut();
    expect(demo.scans, 'nothing is scanned while the question waits').toHaveLength(scans);
    expect(await caller.press('2')).toEqual([REQUEST_CANCELLED]);
    expect(demo.cards, 'nothing was sent').toEqual([]);
    await caller.hearEverythingOut();
    await untilScanned(on.shop, caller);
    expectOnlyScanned(demo);
  });

  it('[T02][F06] while a request is open nothing is scanned; once its outcome was heard, an item that was removed comes again when its turn on the list comes', async () => {
    const on = await begin(await openShop());
    const { shop, world, caller, demo } = on;
    await quietUntil(on, 1);
    await sendInDemo(shop, caller, NO_COFFEE);
    const scans = demo.scans.length;
    expect(scans, 'the second coffee is still to come').toBeLessThan(3);
    // A review that begins by itself would need five seconds.
    await expectNoScanFor(on, 4_000);
    expect(demo.cards.at(-1)?.status).toBe('DELIVERED');
    const lines = await pressUntilSilent(world, caller, '9');
    expect(lines.at(-1)).toBe(ASK_ANOTHER);
    expect(demo.cards.at(-1)?.status).toBe('VERIFIED');
    for (let passed = 0; demo.scans.length < SCANNED.length; passed += STEP_MS) {
      if (passed > LONG_MS) throw new Error('The scans do not go on.');
      await world.pass(STEP_MS);
    }
    expect(demo.scans, 'the list goes on as it is').toEqual(SCANNED);
    const coffee = demo
      .bill()
      ?.lines.filter(({ sku, quantity }) => sku === 'COF-I' && quantity > 0);
    expect(coffee?.map(({ quantity }) => quantity)).toEqual([1]);
    expect(demo.bill()?.totalPaise).toBe(90_000);
  });

  it('[T02][F06] after the call has ended in the middle of the scans nothing more is scanned, and the demo is over', async () => {
    const on = await begin(await openShop());
    const { caller, demo } = on;
    await quietUntil(on, 2);
    await caller.hangUp();
    await expectNoScanFor(on, 2 * LONG_MS);
    expect(demo.scans).toHaveLength(2);
    expect(demo.bill(), 'its bill is gone').toBeNull();
  });
});

describe('[T02] "I\'m finished" and 8 before the last scan', () => {
  const WAYS = [
    { way: '"I\'m finished"', say: (on: Demo) => speak(on.world, on.caller, "I'm finished") },
    { way: '8', say: (on: Demo) => on.caller.press('8') },
  ] as const;

  it.each(WAYS.flatMap((way) => [1, 4].map((count) => ({ ...way, count }))))(
    '[T02][F06] $way with $count scanned: the call says that the rest comes first, the rest is scanned and read, and the review total of the whole bill follows by itself, once; then the offer that was not told yet is read, and the call ends after the quiet',
    async ({ say, count }) => {
      const on = await begin(await openShop());
      const { world, caller, demo } = on;
      await quietUntil(on, count);
      expect(await say(on)).toEqual([SCANS_FIRST]);
      expect(demo.bill()?.state, 'nothing is marked ready before the last scan').toBe('SCANNING');
      await untilReviewTotal(world, caller);
      expect(demo.scans).toEqual(SCANNED);
      expect(demo.bill()).toMatchObject({ state: 'READY', totalPaise: SAMPLE });
      await expectQuietEnd(world, caller, await untilOfferRead(world, caller));
      await expectClosingWords(world, caller);
      expect(caller.lines().filter((line) => line === reviewTotal(SAMPLE))).toHaveLength(1);
      expect(demo.actions, 'marked ready once').toEqual(['Ready']);
    },
  );

  it('[T02][F06] said twice, it brings one review total; a question meanwhile is answered first, and the review total still follows', async () => {
    const on = await begin(await openShop());
    const { world, caller, demo } = on;
    await quietUntil(on, 1);
    expect(await caller.press('8')).toEqual([SCANS_FIRST]);
    expect(await speak(world, caller, "I'm finished")).toEqual([SCANS_FIRST]);
    scriptCoffeeQuestion(world);
    const answer = await speak(world, caller, HOW_MANY_COFFEES);
    expect(answer, 'the question is answered').toHaveLength(1);
    expect(answer[0]).toMatch(/^Instant coffee\. One packet/);
    await untilReviewTotal(world, caller);
    await world.pass(5_000);
    expect(caller.heard(), 'no second review total').toEqual([]);
    expect(demo.actions).toEqual(['Ready']);
  });

  it('[T02][F06] 9 before the last scan finds nothing waiting, and the scans go on', async () => {
    const on = await begin(await openShop());
    const { caller, demo } = on;
    await quietUntil(on, 2);
    expect(await caller.press('9')).toEqual([NOTHING_WAITING]);
    await caller.hearOut();
    await untilScanned(on.shop, caller);
    expect(demo.actions).toEqual([]);
  });
});

describe('[T02] two solo calls and a staffed call side by side', () => {
  it('[T02][F06] two callers whose demos are scanned at the same time: a request on one holds back its own scans alone, and each bill holds only what its own cashier scanned', async () => {
    const shop = await openShop();
    const { world } = shop;
    const first = await begin(shop, NUMBER_A);
    await quietUntil(first, 3);
    const second = await begin(shop, NUMBER_B);
    // The first went on while the second dialled: a new demo beside a bill already scanned.
    expectOnlyScanned(first.demo);
    expect(first.demo.scans).toEqual(SCANNED);
    expect(second.demo.scans.length).toBeLessThan(SCANNED.length);
    expect(shop.simulatedCashiers()).toBe(2);
    expect(first.demo.bill()?.id).not.toBe(second.demo.bill()?.id);
    const whole = JSON.stringify(first.demo.bill());

    await quietUntil(second, 3);
    await sendInDemo(shop, second.caller, ONE_COFFEE);
    const held = second.demo.scans.length;
    expect(held, 'the bill of the second is still scanned').toBeLessThan(SCANNED.length);
    await expectNoScanFor(second, 4_000);
    expect(JSON.stringify(first.demo.bill()), 'the bill of the first').toBe(whole);
    expect([first.demo.actions, first.demo.cards]).toEqual([[], []]);
    expect(await first.caller.press('9'), 'nothing waits there').toEqual([NOTHING_WAITING]);

    const said = await pressUntilSilent(world, second.caller, '9');
    const before = (TOTALS[held - 1] ?? 0) - 24_000;
    expect(said.join(' ')).toBe(`${billNowShows('one packet', before)} ${ASK_ANOTHER}`);
    for (let passed = 0; second.demo.scans.length < SCANNED.length; passed += STEP_MS) {
      if (passed > LONG_MS) throw new Error('The scans do not go on.');
      await world.pass(STEP_MS);
    }
    expect(second.demo.bill()?.totalPaise).toBe(90_000);
    expect(JSON.stringify(first.demo.bill()), 'the bill of the first').toBe(whole);
    expect(first.demo.scans).toEqual(SCANNED);
    await first.caller.hearEverythingOut();
    expect(await first.caller.press('3')).toEqual([totalLine(SAMPLE)]);
  });

  it('[T02][F06] on a staffed call nothing is ever scanned by itself, also while a demo beside it is scanned: its bill changes only by its cashier, and no simulated cashier is its own', async () => {
    const shop = await openShop();
    const { world } = shop;
    const { cashier, caller } = await world.pair(
      await world.openLane(),
      await world.dial(NUMBER_A),
    );
    await caller.hearEverythingOut();
    const bill = JSON.stringify(cashier.bill().lines);
    await world.pass(2 * LONG_MS);
    expect(shop.demos()).toEqual([]);
    expect(shop.simulatedCashiers()).toBe(0);

    const { demo, caller: judge } = await begin(shop, NUMBER_B);
    await untilScanned(shop, judge);
    expect(demo.bill()?.totalPaise).toBe(SAMPLE);
    expect(JSON.stringify(cashier.bill().lines)).toBe(bill);
    expect(cashier.writes().map(({ kind }) => kind)).toEqual(['sampleLoaded']);
    expect(caller.heard(), 'nothing is said on the staffed call').toEqual([]);
    expect(shop.simulatedCashiers(), 'the one of the demo').toBe(1);
  });
});
