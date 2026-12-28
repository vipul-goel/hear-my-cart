import { describe, expect, it } from 'vitest';

import {
  ASK_ANOTHER,
  FEED_LOST,
  ITEMS,
  NOTHING_WAITING,
  NUMBER_A,
  NUMBER_B,
  NUMBER_C,
  ONE_COFFEE,
  RECEIVED,
  SAMPLE,
  billNowShows,
  expectTotal,
  openShop,
  pressUntilSilent,
  sendInDemo,
  startDemo,
  type Caller,
  type Shop,
} from '../solo/helpers/index.js';
import { totalLine } from '../staffed/helpers/words.js';
import { teardownsOf, timersAtRest } from './helpers/after-fault.js';
import { PAIR_AGAIN_ANSWER } from './helpers/platform-answer.js';

/*
 * Faults on solo calls (docs/TEST_PLAN.md, T12, T13 and T14; docs/FEATURES.md, F07 and F08;
 * docs/EDGE_CASES.md, EC-CALL-16 to EC-CALL-18 and EC-FRESH-12): the call's socket drops, the
 * platform reports errors, and a register elsewhere in the shop goes away. A second demo runs
 * beside each and must notice nothing.
 */

/** Two demos side by side. */
async function openTwoDemos(): Promise<{ shop: Shop; caller: Caller; beside: Caller }> {
  const shop = await openShop();
  const caller = await startDemo(shop, NUMBER_A);
  const beside = await startDemo(shop, NUMBER_B);
  return { shop, caller, beside };
}

describe('[T14] the socket of a solo call drops', () => {
  it.each([
    { when: 'with a request that waits for 9', nine: false },
    { when: 'straight after 9, before anything was said of it', nine: true },
  ])(
    '[T14] $when: the caller is told to call again, the demo and its simulated cashier end with the call, no timer of theirs is left, the demo beside it goes on, and a new demo starts from the sample bill [EC-CALL-18]',
    async ({ nine }) => {
      const shop = await openShop();
      const { world } = shop;
      const beside = await startDemo(shop, NUMBER_B);
      const timersBefore = await timersAtRest(world);
      const caller = await startDemo(shop, NUMBER_A);
      const demo = shop.demoOf(caller);
      await sendInDemo(shop, caller, ONE_COFFEE);
      if (nine) {
        // Sent and read, with the clock standing still.
        caller.relay.press('9');
        await caller.relay.sync();
        expect(caller.heard()).toEqual([]);
      }
      const answer = await caller.hangUp('dropped');
      expect(answer?.status).toBe(200);
      expect(answer?.body).toMatch(PAIR_AGAIN_ANSWER);

      expect(teardownsOf(world, caller), 'the end was handled once').toEqual([1, 1, 1]);
      // As built: the bill of a demo goes with its call.
      expect(demo.bill(), 'the demo is over').toBeNull();
      expect(caller.heard(), 'nothing more is said').toEqual([]);
      const actions = demo.actions.length;
      const cards = demo.cards.length;
      expect(await timersAtRest(world), 'the timers of the demo beside it').toBe(timersBefore);
      expect(demo.actions, 'the simulated cashier does nothing more').toHaveLength(actions);
      expect(demo.cards, 'and is shown nothing more').toHaveLength(cards);
      expect(world.services.pairing.linkOf(caller.handle)).toBeNull();

      expect(beside.heard()).toEqual([]);
      await expectTotal(beside, SAMPLE);
      const again = await startDemo(shop, NUMBER_C);
      await expectTotal(again, SAMPLE);
      expect(await pressUntilSilent(world, again, '9')).toEqual([NOTHING_WAITING]);
    },
  );
});

describe('[T12] platform errors on a solo call', () => {
  it('[T12] three in a row with a request that waits for its review: the notice once, and the request, the bill and the keys are as they were; 9 then has it applied and its outcome is heard once [EC-CALL-16, EC-CALL-17]', async () => {
    const { shop, caller, beside } = await openTwoDemos();
    const { world } = shop;
    const demo = shop.demoOf(caller);
    await sendInDemo(shop, caller, ONE_COFFEE);
    const bill = JSON.stringify(demo.bill());

    for (let sent = 0; sent < 3; sent += 1) caller.relay.platformError('a refused token');
    await caller.relay.sync();
    await world.settle();
    // No time passes up to the 9: a review that begins by itself would need five seconds.
    expect(caller.heard()).toEqual([FEED_LOST]);
    expect(JSON.stringify(demo.bill())).toBe(bill);
    expect(demo.cards.at(-1)?.status).toBe('DELIVERED');
    expect(await caller.press('3'), 'the total').toEqual([totalLine(SAMPLE)]);

    expect(await pressUntilSilent(world, caller, '9')).toEqual([
      billNowShows('one packet', 90_000),
      ASK_ANOTHER,
    ]);
    expect(demo.cards.filter((card) => card.status === 'VERIFIED')).toHaveLength(1);
    expect(beside.heard()).toEqual([]);
    await expectTotal(beside, SAMPLE);
  });
});

describe('[T13] a solo call has no register to lose', () => {
  it('[T13] with a cashier’s register gone in the same shop for ten minutes: no notice, and the total is given at once [EC-FRESH-12]', async () => {
    const { shop, caller, beside } = await openTwoDemos();
    const { world } = shop;
    const cashier = await world.openLane();
    await cashier.disconnect();
    await sendInDemo(shop, caller, ONE_COFFEE);
    expect(await pressUntilSilent(world, caller, '9')).toEqual([
      billNowShows('one packet', 90_000),
      ASK_ANOTHER,
    ]);
    await world.pass(600_000);
    expect(world.services.store.current(cashier.lane)?.sourceHealth, 'the lane').toBe('stale');
    expect(caller.heard(), 'no notice on the solo call').toEqual([]);
    expect(beside.heard()).toEqual([]);
    await expectTotal(caller, 90_000);
    await expectTotal(beside, SAMPLE);
    expect(
      shop
        .demoOf(caller)
        .bill()
        ?.lines.find(({ sku }) => sku === ITEMS.coffee.sku),
    ).toMatchObject({ quantity: 1 });
    expect(caller.lines()).not.toContain(FEED_LOST);
    expect(caller.lines().filter((line) => line === RECEIVED)).toHaveLength(1);
  });
});
