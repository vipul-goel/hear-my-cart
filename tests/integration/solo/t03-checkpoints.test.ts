import { describe, expect, it } from 'vitest';

import {
  ASK_ANOTHER,
  NUMBER_A,
  ONE_COFFEE,
  RECEIVED,
  RICE_DISCOUNT,
  SAMPLE,
  SENDING,
  amountsIn,
  askAboutCoffee,
  askInDemo,
  billNowShows,
  expectClosingWords,
  expectQuietEnd,
  expectTotal,
  inWords,
  openShop,
  pressForReview,
  pressUntilSilent,
  riceDiscountApplied,
  sendInDemo,
  startDemo,
  type SpokenRequest,
} from './helpers/index.js';

/*
 * The documented key path of a solo call from the welcome to its end, in both orders
 * (docs/FEATURES.md, section 3.2 and "Checkpoint totals"; docs/EDGE_CASES.md, EC-SOLO-04, -07, -08,
 * -18 and -23). The playback tracker is the scripted one, so these calls show the path given a
 * readback that is known to have finished. They are no evidence for a live call.
 */

interface Step {
  readonly request: SpokenRequest;
  /** What the caller hears of the approved change. */
  readonly outcome: string;
  /** The total of the bill after it, in paise. */
  readonly total: number;
}

const coffee = (total: number): Step => ({
  request: ONE_COFFEE,
  outcome: billNowShows('one packet', total),
  total,
});
const rice = (total: number): Step => ({
  request: RICE_DISCOUNT,
  outcome: riceDiscountApplied(total),
  total,
});

interface Order {
  readonly order: string;
  readonly totals: string;
  readonly steps: readonly Step[];
  /**
   * Every amount the caller hears on the path from the last scan on, in order. The rice offer is
   * forty rupees.
   */
  readonly amounts: readonly number[];
}

const ORDERS: readonly Order[] = [
  {
    order: 'coffee first',
    totals: '1,140, 900 and 860',
    steps: [coffee(90_000), rice(86_000)],
    amounts: [90_000, 4_000, 86_000, 86_000],
  },
  {
    order: 'rice first',
    totals: '1,140, 1,100 and 860',
    steps: [rice(110_000), coffee(86_000)],
    amounts: [4_000, 110_000, 86_000, 86_000],
  },
];

describe('[T03][F06] the documented solo path, from 1 to the end of the call', () => {
  it.each(ORDERS)(
    '[T03][F06] $order: 1, a question about the coffee, a request, 1, 9, the other request, 1, 9, 8; the bill goes through $totals rupees, each change is told with the new total and what to do next, the review total is 860 rupees, and the call ends after the quiet (EC-SOLO-04, -07, -08, -18, -23)',
    async ({ steps, amounts }) => {
      const shop = await openShop();
      const { world } = shop;
      const caller = await startDemo(shop, NUMBER_A);
      const demo = shop.demoOf(caller);
      expect(demo.bill()).toMatchObject({ totalPaise: SAMPLE, state: 'SCANNING' });

      await askAboutCoffee(world, caller);
      for (const { request, outcome, total } of steps) {
        await sendInDemo(shop, caller, request);
        const said = await pressUntilSilent(world, caller, '9');
        expect(said.join(' '), 'the outcome, then what to do next').toBe(
          `${outcome} ${ASK_ANOTHER}`,
        );
        expect(demo.bill(), 'the bill behind it').toMatchObject({ totalPaise: total });
        expect(demo.cards.at(-1)?.status).toBe('VERIFIED');
      }

      const review = await pressForReview(caller, '8', 86_000);
      expect(demo.bill()).toMatchObject({ totalPaise: 86_000, state: 'READY' });
      await expectQuietEnd(world, caller, review);
      await expectClosingWords(world, caller);
      expect(amountsIn(caller.said()), 'every amount on the path').toEqual(amounts.map(inWords));
      expect(caller.read(), 'nothing that was told so is read as well').toEqual([]);
    },
  );

  it.each(ORDERS)(
    '[T03][F06] $order: a caller who asks for the total with 3 at each checkpoint hears $totals rupees, and an open request changes none of them (EC-SOLO-23)',
    async ({ steps }) => {
      const shop = await openShop();
      const { world } = shop;
      const caller = await startDemo(shop, NUMBER_A);
      let total = SAMPLE;
      await expectTotal(caller, total);
      for (const step of steps) {
        await sendInDemo(shop, caller, step.request);
        await expectTotal(caller, total);
        await pressUntilSilent(world, caller, '9');
        ({ total } = step);
        await expectTotal(caller, total);
      }
      expect(total).toBe(86_000);
    },
  );
});

describe('[F06] a request sent in a demo', () => {
  it('[F06] after the fresh 1 the caller hears "Sending your request." and then that the simulated cashier received it (EC-SOLO-04)', async () => {
    const shop = await openShop();
    const { world } = shop;
    const caller = await startDemo(shop, NUMBER_A);
    await askInDemo(world, caller, ONE_COFFEE);
    await caller.hearReadbackOut();
    const said = await pressUntilSilent(world, caller, '1');
    expect(shop.demoOf(caller).cards.map(({ status }) => status)).toEqual(['QUEUED', 'DELIVERED']);
    expect(said).toEqual([SENDING, RECEIVED]);
  });
});
