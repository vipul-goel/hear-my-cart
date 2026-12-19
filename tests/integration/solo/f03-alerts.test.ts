import { describe, expect, it } from 'vitest';

import {
  ASK_ANOTHER,
  NUMBER_A,
  NUMBER_B,
  ONE_COFFEE,
  RICE_DISCOUNT,
  SAMPLE,
  aboutItem,
  billNowShows,
  expectTotal,
  openShop,
  plainAnswer,
  pressUntilSilent,
  riceDiscountApplied,
  sendInDemo,
  startDemo,
  type Caller,
  type Shop,
  type SpokenRequest,
} from './helpers/index.js';

/*
 * Alerts and a watch in solo demos (docs/FEATURES.md, F03 and section 6.6). In a demo only the
 * caller's own requests change the bill, and one change gives one announcement, also when an alert
 * or a watch and a request both match it (F03, criterion 6). So with everything turned on, a change
 * is told once, in the words of the request's outcome, and only to the caller whose bill it is.
 */

const ALERTS_ON = 'Turn on repeat and discount alerts.';
const FOLLOW = 'Follow the instant coffee.';
/** As built. */
const FOLLOWING = 'I am now following instant coffee. I will tell you when it changes.';

/** A demo whose caller turned on both alerts and follows the instant coffee, and was told so. */
async function startWithAlerts(shop: Shop, number: string): Promise<Caller> {
  const { model } = shop.world;
  model.whenAsked(ALERTS_ON, plainAnswer({ kind: 'alerts', repeats: true, discounts: true }));
  model.whenAsked(
    FOLLOW,
    aboutItem('instant coffee', (ref) => ({ kind: 'watch', ref })),
  );
  const caller = await startDemo(shop, number);
  // No document gives the words for an alert turned on, only what they must mention.
  const alerts = await caller.say(ALERTS_ON);
  expect(alerts, 'the alerts are on').toHaveLength(1);
  expect(alerts[0]).toMatch(/\balerts are on\b/i);
  expect(alerts[0], 'with what matches already').toMatch(/\btwo packets of instant coffee\b/i);
  await caller.hearOut();
  expect(await caller.say(FOLLOW), 'the coffee is followed').toEqual([FOLLOWING]);
  await caller.hearOut();
  return caller;
}

describe('[F06][F03] alerts in solo demos', () => {
  it.each<{ what: string; request: SpokenRequest; outcome: string; total: number }>([
    {
      what: 'the coffee they follow',
      request: ONE_COFFEE,
      outcome: billNowShows('one packet', 90_000),
      total: 90_000,
    },
    {
      what: 'a discount',
      request: RICE_DISCOUNT,
      outcome: riceDiscountApplied(110_000),
      total: 110_000,
    },
  ])(
    '[F06][F03] with the alerts on in two demos, a request that changes $what is announced once to its own caller, and the other hears nothing of it; then the other way round',
    async ({ request, outcome, total }) => {
      const shop = await openShop();
      const { world } = shop;
      const first = await startWithAlerts(shop, NUMBER_A);
      const second = await startWithAlerts(shop, NUMBER_B);

      const turns = [
        { own: first, other: second, otherTotal: SAMPLE },
        { own: second, other: first, otherTotal: total },
      ];
      for (const { own, other, otherTotal } of turns) {
        const sentBefore = other.relay.messages().length;
        await sendInDemo(shop, own, request);
        const said = await pressUntilSilent(world, own, '9');
        expect(said.join(' '), 'one change, one announcement').toBe(`${outcome} ${ASK_ANOTHER}`);
        // Longer than a held alert can wait.
        await world.pass(10_000);
        expect(own.heard()).toEqual([]);
        expect(other.relay.messages(), 'nothing on the other call').toHaveLength(sentBefore);
        await expectTotal(own, total);
        await expectTotal(other, otherTotal);
      }
    },
  );
});
