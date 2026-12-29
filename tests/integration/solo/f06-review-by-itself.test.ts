import { describe, expect, it } from 'vitest';

import {
  ASK_ANOTHER,
  ASK_ANOTHER_PAUSED,
  ITEMS,
  KEPT_OPEN,
  NOTHING_WAITING,
  NUMBER_A,
  ONE_COFFEE,
  RECEIVED,
  REVIEW_TOTAL_WAITS_FOR_SPEECH,
  SPEECH_PAUSED,
  SPEECH_RESUMED,
  billNowShows,
  expectClosingWords,
  expectQuietEnd,
  hearWithdrawOffer,
  openShop,
  plainAnswer,
  pressUntilSilent,
  reviewTotal,
  sendInDemo,
  startDemo,
  untilSilent,
  type Caller,
  type Shop,
  type WatchedDemo,
} from './helpers/index.js';
import { reviewTotalPaused } from '../staffed/helpers/words.js';

/*
 * A solo demo in which the caller presses no 8 and no 9, over whole calls (docs/FEATURES.md, F06
 * "Solo mode" and section 6.2): the simulated cashier begins its review by itself, and "I'm
 * finished" gives the review total. The playback tracker is the scripted one; nothing here is
 * evidence for a live call.
 */

const ONE_PACKET = billNowShows('one packet', 90_000);
const FINISHED = "I'm finished.";

/** How long after the receipt line the caller has, and how exactly the start is held here. */
const REVIEW_AFTER_MS = 5_000;
/** How long a request waits at most when no offer to withdraw waits, counted from its receipt. */
const AT_LATEST_MS = 30_000;

interface Call {
  readonly shop: Shop;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
}

/** A solo caller whose receipt line was heard to its end just now. */
async function atTheReceipt(): Promise<Call> {
  const shop = await openShop();
  const caller = await startDemo(shop, NUMBER_A);
  await sendInDemo(shop, caller, ONE_COFFEE);
  return { shop, caller, demo: shop.demoOf(caller) };
}

const decisionsOf = ({ demo }: Call): string[] =>
  demo.actions.filter((action) => action !== 'CardRendered');

/** The request waits: nothing was decided. */
function expectWaiting(call: Call): void {
  expect(decisionsOf(call), 'nothing is decided').toEqual([]);
  expect(call.demo.cards.at(-1)?.status).toBe('DELIVERED');
}

/** The change was made once: one coffee, 90000 paise. */
function expectApplied(call: Call): void {
  expect(decisionsOf(call), 'one approval').toEqual(['ApplyRequest']);
  expect(call.demo.bill()?.totalPaise).toBe(90_000);
  const coffee = call.demo.bill()?.lines.find(({ sku }) => sku === ITEMS.coffee.sku);
  expect(coffee?.quantity).toBe(1);
}

/** The outcome and what to do next are heard, and nothing after them. */
async function expectOutcome({ shop, caller }: Call): Promise<void> {
  expect(await untilSilent(shop.world, caller, caller.heard())).toEqual([ONE_PACKET, ASK_ANOTHER]);
}

describe('[T02][F06] a solo demo without 8 and 9', () => {
  it('[T02][F06] the review begins by itself five seconds after the receipt line, the caller hears its outcome, and "I\'m finished." gives the review total and then the quiet end', async () => {
    const call = await atTheReceipt();
    const { shop, caller, demo } = call;
    await shop.world.pass(REVIEW_AFTER_MS - 100);
    expectWaiting(call);
    expect(caller.heard()).toEqual([]);
    await shop.world.pass(200);
    expectApplied(call);
    await expectOutcome(call);

    const total = reviewTotal(90_000);
    expect(await caller.say(FINISHED)).toEqual([total]);
    expect(shop.world.model.asked(), 'the model is not asked').not.toContain(FINISHED);
    expect(demo.bill()?.state).toBe('READY');
    await expectQuietEnd(shop.world, caller, total);
    await expectClosingWords(shop.world, caller);
    expect(decisionsOf(call), 'one approval, then ready').toEqual(['ApplyRequest', 'Ready']);
  });

  it('[T02][F06] a sign of the caller every four seconds puts the review off, but not longer than thirty seconds after the receipt', async () => {
    const call = await atTheReceipt();
    const { shop, caller } = call;
    const { world } = shop;
    const from = world.scheduler.now();
    // A key that does nothing. The receipt was made some seconds before `from`.
    while (decisionsOf(call).length === 0 && world.scheduler.now() < from + AT_LATEST_MS) {
      caller.relay.press('5');
      await caller.relay.sync();
      await world.pass(4_000);
    }
    expect(world.scheduler.now() - from).toBeGreaterThan(2 * REVIEW_AFTER_MS);
    expectApplied(call);
    caller.heard();
    await untilSilent(world, caller);
  });

  it('[T02][F06] "I\'m finished." while the request waits is answered as 8 is, but that the line names no key: it still waits, and its review then begins by itself', async () => {
    const call = await atTheReceipt();
    const { shop, caller, demo } = call;
    expect(await caller.say(FINISHED)).toEqual([REVIEW_TOTAL_WAITS_FOR_SPEECH]);
    expectWaiting(call);
    expect(demo.bill()?.state).toBe('SCANNING');
    await caller.hearOut();
    await shop.world.pass(REVIEW_AFTER_MS + 100);
    expectApplied(call);
    await expectOutcome(call);
    expect(await caller.say(FINISHED)).toEqual([reviewTotal(90_000)]);
    await caller.hearEverythingOut();
  });

  it('[T02][F06] 9 begins the review at once, and none begins by itself after it', async () => {
    const call = await atTheReceipt();
    const { shop, caller } = call;
    expect(await pressUntilSilent(shop.world, caller, '9')).toEqual([ONE_PACKET, ASK_ANOTHER]);
    expectApplied(call);
    await shop.world.pass(2 * AT_LATEST_MS);
    expect(caller.heard()).toEqual([]);
    expectApplied(call);
  });

  it('[T02][F06] a request withdrawn in time is not reviewed later, and nothing is said about a review', async () => {
    const call = await atTheReceipt();
    const { shop, caller, demo } = call;
    await hearWithdrawOffer(caller, 'instant coffee');
    const said = await pressUntilSilent(shop.world, caller, '1');
    expect(said.at(-1)).toBe(ASK_ANOTHER);
    expect(demo.cards.at(-1)?.status).toBe('WITHDRAWN');
    await shop.world.pass(2 * AT_LATEST_MS);
    expect(caller.heard()).toEqual([]);
    expect(decisionsOf(call)).toEqual([]);
    expect(await pressUntilSilent(shop.world, caller, '9')).toEqual([NOTHING_WAITING]);
  });

  it('[T02][F06] a call that ends before the review begins: the simulated cashier decides nothing', async () => {
    const call = await atTheReceipt();
    await call.shop.world.pass(REVIEW_AFTER_MS - 1_000);
    await call.caller.hangUp();
    const actions = [...call.demo.actions];
    await call.shop.world.pass(2 * AT_LATEST_MS);
    expect(call.demo.actions).toEqual(actions);
    expect(decisionsOf(call)).toEqual([]);
  });

  it('[T02][F06] "I\'m finished." while an offer to withdraw waits for its key withdraws nothing and ends nothing; the 2 still keeps the request', async () => {
    const call = await atTheReceipt();
    const { shop, caller, demo } = call;
    // While a confirmation waits, the words go to the model as any others do.
    shop.world.model.whenAsked(FINISHED, plainAnswer({ kind: 'finish' }));
    await hearWithdrawOffer(caller, 'instant coffee');
    const said = await caller.say(FINISHED);
    expect(said.join(' ')).not.toContain(ONE_PACKET);
    expect(said).not.toContain(reviewTotal(114_000));
    expectWaiting(call);
    expect(demo.bill()?.state).toBe('SCANNING');
    await caller.hearReadbackOut();
    caller.heard();
    expect(await caller.press('2')).toEqual([KEPT_OPEN]);
    await untilSilent(shop.world, caller);
    await shop.world.pass(REVIEW_AFTER_MS);
    caller.heard();
    expectApplied(call);
    await caller.hearEverythingOut();
  });

  it.each([
    {
      how: '8',
      finish: ({ caller }: Call) => caller.press('8'),
      // Speech is still paused, so the line names the key.
      total: reviewTotalPaused(90_000),
    },
    {
      how: 'star, which turns speech on again, and then "I\'m finished."',
      finish: async ({ caller }: Call) => {
        expect(await caller.press('*')).toEqual([SPEECH_RESUMED]);
        await caller.hearEverythingOut();
        return caller.say(FINISHED);
      },
      total: reviewTotal(90_000),
    },
  ])(
    '[T02][F06] with speech paused the review begins by itself too, and the line after its outcome names star and 8; $how gives the review total',
    async ({ finish, total }) => {
      const call = await atTheReceipt();
      const { shop, caller, demo } = call;
      expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
      await caller.hearEverythingOut();
      await shop.world.pass(REVIEW_AFTER_MS + 100);
      expect(await untilSilent(shop.world, caller, caller.heard())).toEqual([
        ONE_PACKET,
        ASK_ANOTHER_PAUSED,
      ]);
      expectApplied(call);
      expect(await finish(call)).toEqual([total]);
      expect(demo.bill()?.state).toBe('READY');
      await caller.hearEverythingOut();
    },
  );

  it('[T02][F06] the receipt line, also said again with 7, names no key', async () => {
    const call = await atTheReceipt();
    expect(await call.caller.press('7')).toEqual([RECEIVED]);
    expect(RECEIVED).not.toMatch(/\d|\bpress\b/i);
    await call.caller.hearEverythingOut();
  });
});
