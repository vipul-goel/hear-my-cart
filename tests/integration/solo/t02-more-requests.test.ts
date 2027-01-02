import { describe, expect, it } from 'vitest';

import {
  HOW_TO_ANSWER,
  aboutStoreItem,
  byItsWords,
} from '../staffed/more-requests-call-support.js';
import { speak } from '../staffed/spoken-support.js';
import {
  ASK_ANOTHER,
  NUMBER_A,
  RECEIVED,
  SAMPLE,
  SCANNED,
  SENDING,
  expectDemoStarted,
  openShop,
  pressUntilSilent,
  type Caller,
  type Shop,
  type WatchedDemo,
  type World,
} from './helpers/index.js';

/*
 * An item that the caller of a solo demo asks for while the simulated cashier is still scanning
 * (docs/TEST_PLAN.md, T02; docs/FEATURES.md, F06 "Solo mode"). What an approved request has put on the
 * bill is there already, so for each unit of it one scan of that item is left out. Everything else of
 * the list comes as it is, and a caller who changes nothing ends with the sample bill.
 */

const STEP_MS = 100;
/** Longer than any scan waits for a caller who is quiet. */
const LONG_MS = 30_000;

interface Demo {
  readonly shop: Shop;
  readonly world: World;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
}

/** A demo that began just now: its first line was heard out and nothing is scanned yet. */
async function begin(): Promise<Demo> {
  const shop = await openShop();
  const { world } = shop;
  const caller = await world.dial(NUMBER_A);
  await caller.hearEverythingOut();
  expectDemoStarted(await caller.press('1'));
  await caller.hearEverythingOut();
  return { shop, world, caller, demo: shop.demoOf(caller) };
}

/** The caller stays quiet until so many items were scanned, and hears them read. */
async function quietUntil({ world, caller, demo }: Demo, count: number): Promise<void> {
  for (let quiet = 0; demo.scans.length < count; quiet += STEP_MS) {
    if (quiet > LONG_MS) throw new Error(`Only ${String(demo.scans.length)} items were scanned.`);
    if (caller.playing().length > 0) await caller.hearOut();
    else await world.pass(STEP_MS);
  }
  await caller.hearEverythingOut();
}

/** The caller stays quiet until nothing has been scanned or read for a long while. */
async function untilNothingIsScanned({ world, caller, demo }: Demo): Promise<void> {
  for (let quiet = 0; quiet < LONG_MS; quiet += STEP_MS) {
    const before = demo.scans.length;
    if (caller.playing().length > 0) {
      await caller.hearOut();
      quiet = 0;
    } else {
      await world.pass(STEP_MS);
    }
    if (demo.scans.length !== before) quiet = 0;
  }
  expect(caller.heard(), 'nothing but what is read of the bill').toEqual([]);
}

/** How many of each item are on the bill at the end. */
const countsOf = (demo: WatchedDemo): Record<string, number> =>
  Object.fromEntries(
    (demo.bill()?.lines ?? [])
      .filter(({ quantity }) => quantity > 0)
      .map(({ sku, quantity }) => [sku, quantity]),
  );

/** The sample bill, as the demo scans it. */
const SAMPLE_COUNTS = { 'COF-I': 2, RIC: 1, BRD: 1, TEA: 1 };

/** The caller asks for so many of an item, and the request is sent and received. */
async function askToAdd(
  { world, caller, demo }: Demo,
  words: string,
  item: string,
  quantity: number,
  says: RegExp,
): Promise<void> {
  const cards = demo.cards.length;
  world.model.whenAsked(
    words,
    aboutStoreItem(item, (ref) => ({ kind: 'addDraft', ref, quantity })),
  );
  const heard = await speak(world, caller, words);
  expect(heard).toHaveLength(1);
  expect(heard[0]).toMatch(says);
  expect(heard[0]?.endsWith(`?${HOW_TO_ANSWER}`)).toBe(true);
  await caller.hearReadbackOut();
  expect(demo.cards, 'a readback sends nothing').toHaveLength(cards);
  expect(await caller.press('1')).toEqual([SENDING]);
  await caller.hearEverythingOut();
  expect(caller.heard()).toEqual([RECEIVED]);
}

/** 9: the review begins at once, and its outcome is heard. */
async function approved({ world, caller, demo }: Demo): Promise<string> {
  const said = await pressUntilSilent(world, caller, '9');
  expect(said.at(-1)).toBe(ASK_ANOTHER);
  expect(demo.cards.at(-1)?.status).toBe('VERIFIED');
  return said.join(' ');
}

describe('[T02] an item asked for before the demo has scanned it', () => {
  it('[T02][F06] "Add a tea." before the tea is scanned: it is on the bill once the cashier approves, its scan is left out, and the bill ends with one tea and the total of the sample', async () => {
    const on = await begin();
    const { demo } = on;
    await quietUntil(on, 1);
    await askToAdd(on, 'Add a tea.', 'tea', 1, /^Ask the cashier to add one box of tea, /);
    const outcome = await approved(on);
    expect(outcome).toMatch(/^Your bill now shows one box of tea, one hundred sixty rupees\. /);
    expect(countsOf(demo)['TEA']).toBe(1);
    await untilNothingIsScanned(on);
    expect(demo.scans).toEqual(SCANNED.filter((sku) => sku !== 'TEA'));
    expect(countsOf(demo)).toEqual(SAMPLE_COUNTS);
    expect(demo.bill()?.totalPaise).toBe(SAMPLE);
  });

  it('[T02][F06] two boxes asked for: the one scan of tea is left out, and the bill ends with the two that were asked for', async () => {
    const on = await begin();
    const { demo } = on;
    await quietUntil(on, 2);
    await askToAdd(
      on,
      'Add two boxes of tea.',
      'tea',
      2,
      /^Ask the cashier to add two boxes of tea, /,
    );
    await approved(on);
    await untilNothingIsScanned(on);
    expect(demo.scans).toEqual(SCANNED.filter((sku) => sku !== 'TEA'));
    expect(countsOf(demo)).toEqual({ ...SAMPLE_COUNTS, TEA: 2 });
    expect(demo.bill()?.totalPaise).toBe(130_000);
  });

  it('[T02][F06] one unit leaves out one scan: the instant coffee, asked for while the bill is empty, still ends at two', async () => {
    const on = await begin();
    const { demo } = on;
    expect(demo.scans, 'nothing is scanned yet').toEqual([]);
    await askToAdd(
      on,
      'Add an instant coffee.',
      'instant coffee',
      1,
      /^Ask the cashier to add one packet of instant coffee, /,
    );
    expect(demo.scans, 'nothing is scanned while it is asked for').toEqual([]);
    await approved(on);
    await untilNothingIsScanned(on);
    expect(demo.scans).toEqual(['RIC', 'COF-I', 'BRD', 'TEA']);
    expect(countsOf(demo)).toEqual(SAMPLE_COUNTS);
    expect(demo.bill()?.totalPaise).toBe(SAMPLE);
  });

  it('[T02][F06] an addition that was withdrawn leaves out nothing: the whole list is scanned', async () => {
    const on = await begin();
    const { world, caller, demo } = on;
    await quietUntil(on, 1);
    await askToAdd(on, 'Add a tea.', 'tea', 1, /^Ask the cashier to add one box of tea, /);
    expect(await caller.press('6')).toHaveLength(2);
    await caller.hearReadbackOut();
    const said = await pressUntilSilent(world, caller, '1');
    expect(said.join(' ')).toMatch(/\bwithdr(?:ew|awn)\b/i);
    expect(demo.cards.at(-1)?.status).toBe('WITHDRAWN');
    await untilNothingIsScanned(on);
    expect(demo.scans).toEqual(SCANNED);
    expect(countsOf(demo)).toEqual(SAMPLE_COUNTS);
    expect(demo.bill()?.totalPaise).toBe(SAMPLE);
  });

  it('[T02][F06] an item that the demo never scans, asked for in the middle: the whole list still comes, and the bill ends with it as well', async () => {
    const on = await begin();
    const { demo } = on;
    await quietUntil(on, 2);
    await askToAdd(
      on,
      'Add a filter coffee.',
      'filter coffee',
      1,
      /^Ask the cashier to add one packet of filter coffee, /,
    );
    await approved(on);
    await untilNothingIsScanned(on);
    expect(demo.scans).toEqual(SCANNED);
    expect(countsOf(demo)).toEqual({ ...SAMPLE_COUNTS, 'COF-F': 1 });
    expect(demo.bill()?.totalPaise).toBe(140_000);
  });

  it('[T02][F06] the help of the cashier, asked for in the middle, leaves the list and the bill as they are: 1,140 rupees at the end', async () => {
    const on = await begin();
    const { world, caller, demo } = on;
    await quietUntil(on, 2);
    world.model.whenAsked('I need a bag.', byItsWords);
    expect(await speak(world, caller, 'I need a bag.')).toHaveLength(1);
    await caller.hearReadbackOut();
    expect(await caller.press('1')).toEqual([SENDING]);
    const scans = demo.scans.length;
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([RECEIVED]);
    expect(demo.cards.at(-1)?.status, 'the review has not begun').toBe('DELIVERED');
    expect(demo.scans, 'nothing is scanned while the request is open').toHaveLength(scans);
    expect(await pressUntilSilent(world, caller, '9')).not.toEqual([]);
    await untilNothingIsScanned(on);
    expect(demo.scans).toEqual(SCANNED);
    expect(countsOf(demo)).toEqual(SAMPLE_COUNTS);
    expect(demo.bill()?.totalPaise).toBe(SAMPLE);
  });

  it('[T02][F06] a caller who asks for nothing ends with the sample bill at 1,140 rupees', async () => {
    const on = await begin();
    await untilNothingIsScanned(on);
    expect(on.demo.scans).toEqual(SCANNED);
    expect(countsOf(on.demo)).toEqual(SAMPLE_COUNTS);
    expect(on.demo.bill()?.totalPaise).toBe(SAMPLE);
    expect([on.demo.actions, on.demo.cards]).toEqual([[], []]);
  });
});

describe('[T02] the offer to withdraw in a demo', () => {
  it('[T02][F06] names the item that was asked for', async () => {
    const on = await begin();
    await quietUntil(on, 1);
    await askToAdd(on, 'Add a tea.', 'tea', 1, /^Ask the cashier to add one box of tea, /);
    const offered = await on.caller.press('6');
    expect(offered).toEqual([
      RECEIVED,
      expect.stringMatching(
        /\bwithdraw your request\b.*\btea\? Please say yes to withdraw it, or no to keep it\.$/,
      ),
    ]);
    await on.caller.hearReadbackOut();
    expect(await on.caller.press('2')).toHaveLength(1);
    await approved(on);
  });
});
