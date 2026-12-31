import { describe, expect, it } from 'vitest';

import {
  ASK_ANOTHER,
  NOTHING_WAITING,
  NUMBER_A,
  NUMBER_B,
  NUMBER_C,
  ONE_COFFEE,
  SAMPLE,
  askAboutCoffee,
  billNowShows,
  expectDemoStarted,
  expectTotal,
  openShop,
  pressUntilSilent,
  sendInDemo,
  startDemo,
  untilScanned,
} from './helpers/index.js';

/*
 * Solo calls side by side (docs/TEST_PLAN.md, T02; docs/EDGE_CASES.md, EC-SOLO-01 to -03): each call
 * has a bill of its own, which starts empty and is scanned to 114000 paise by a simulated cashier of
 * its own, whatever other callers did or do.
 */

describe('[T02] solo calls side by side', () => {
  it('[T02] two callers press 1 at the same moment: each hears that the cashier is simulated and has an empty bill, which is scanned by itself to a total of 1,140 rupees; a change on one is never heard or seen on the other; and the bill of a third call after them is scanned to 1,140 rupees again (EC-SOLO-01, -02, -03)', async () => {
    const shop = await openShop();
    const { world } = shop;
    const first = await world.dial(NUMBER_A);
    const second = await world.dial(NUMBER_B);
    first.relay.press('1');
    second.relay.press('1');
    await world.settle();
    for (const caller of [first, second]) {
      expectDemoStarted(caller.heard());
      expect(shop.demoOf(caller).bill()).toMatchObject({ state: 'SCANNING', lines: [] });
    }
    for (const caller of [first, second]) await caller.hearEverythingOut();
    for (const caller of [first, second]) {
      await untilScanned(shop, caller);
      await expectTotal(caller, SAMPLE);
    }
    expect(shop.simulatedCashiers(), 'a simulated cashier for each').toBe(2);
    expect(shop.demoOf(first).bill()?.id).not.toBe(shop.demoOf(second).bill()?.id);

    const bystander = shop.demoOf(second);
    const before = JSON.stringify(bystander.bill());
    const sentBefore = second.relay.messages().length;
    await sendInDemo(shop, first, ONE_COFFEE);
    expect(second.relay.messages(), 'the request is not heard there').toHaveLength(sentBefore);
    // A request waits for the first caller's 9, not for the second's. No time passes at the key: a
    // review that begins by itself would need five seconds.
    expect(await second.press('9')).toEqual([NOTHING_WAITING]);
    expect(shop.demoOf(first).cards.at(-1)?.status).toBe('DELIVERED');

    const sentSince = second.relay.messages().length;
    const outcome = await pressUntilSilent(world, first, '9');
    expect(outcome.join(' ')).toBe(`${billNowShows('one packet', 90_000)} ${ASK_ANOTHER}`);
    expect(shop.demoOf(first).bill()?.totalPaise).toBe(90_000);
    expect(second.relay.messages(), 'the change is not heard there').toHaveLength(sentSince);
    expect(JSON.stringify(bystander.bill()), 'nor seen on that bill').toBe(before);
    expect([bystander.actions, bystander.cards]).toEqual([[], []]);
    await askAboutCoffee(world, second);
    await expectTotal(second, SAMPLE);
    await expectTotal(first, 90_000);

    await first.hangUp();
    const third = await startDemo(shop, NUMBER_C);
    await expectTotal(third, SAMPLE);
    await askAboutCoffee(world, third);
    expect(shop.demoOf(third).bill()?.totalPaise).toBe(SAMPLE);
    expect(shop.simulatedCashiers()).toBe(3);
  });
});
