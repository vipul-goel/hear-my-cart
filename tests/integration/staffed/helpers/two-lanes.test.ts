import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  ITEMS,
  ONE_COFFEE,
  ON_SCREEN,
  SENDING,
  TOTAL_A,
  TOTAL_B,
  askAndSend,
  askFor,
  billNowShows,
  endStaffedTest,
  expectNothingCrossed,
  expectOutcomeOnce,
  expectUntouched,
  markLane,
  openTwoLanes,
  totalLine,
} from './index.js';

/* The helpers of the staffed tests at work (docs/TEST_PLAN.md, T01, T06 and T09). */

describe('[T01] two lanes and two calls on one server', () => {
  it('[T01] each call is linked to its own lane and hears its own total, with nothing still playing', async () => {
    const { world, a, b } = await openTwoLanes();
    expect(a.cashier.bill().totalPaise).toBe(TOTAL_A);
    expect(b.cashier.bill().totalPaise).toBe(TOTAL_B);
    expect(world.services.pairing.linkOf(a.caller.handle)?.lane).toBe(a.cashier.lane);
    expect(world.services.pairing.linkOf(b.caller.handle)?.lane).toBe(b.cashier.lane);
    expect([...a.caller.playing(), ...b.caller.playing()]).toEqual([]);

    expect(await a.caller.press('3')).toEqual([totalLine(TOTAL_A)]);
    expect(await b.caller.press('3')).toEqual([totalLine(TOTAL_B)]);
    expectNothingCrossed(world, a, b);
    expectNothingCrossed(world, b, a);
  });

  it('[T01][T06] a request by speech, read back and sent by a fresh 1, is one card on its own lane; the cashier approves it and the outcome is heard once, while the other lane hears and shows nothing', async () => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);

    await askFor(world, a, ONE_COFFEE);
    await a.caller.hearReadbackOut();
    expect(a.caller.heard()).toEqual([]);
    expect(a.cashier.cards(), 'a readback sends nothing').toEqual([]);
    expect(await a.caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    const card = a.cashier.card();
    expect(card).toMatchObject({ status: 'DELIVERED', existingQuantity: 2, requestedQuantity: 1 });
    expect(a.cashier.cardFrames(card.requestId).cards).toBe(1);
    await a.caller.hearOut();

    const writes = a.cashier.writes().length;
    expect(await a.cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expect(a.cashier.card().status).toBe('VERIFIED');
    expect(a.cashier.writes().length - writes, 'one write').toBe(1);
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(a.cashier.bill().totalPaise).toBe(90_000);
    expectUntouched(bystander, a);
  });

  it('[T01] a real crossing fails the bystander check: the other cashier scans, or the other call is asked something', async () => {
    const { world, a, b } = await openTwoLanes();
    const beforeScan = markLane(world, b);
    expectUntouched(beforeScan, a);
    expect(await b.cashier.scan(ITEMS.filterCoffee)).toEqual(APPLIED);
    expect(() => {
      expectUntouched(beforeScan);
    }).toThrow(/sent to the register/);

    const beforeLine = markLane(world, b);
    expect(await b.caller.press('3')).toHaveLength(1);
    expect(() => {
      expectUntouched(beforeLine);
    }).toThrow(/sent to the call/);
  });

  it('[T01] a card, an item or an amount of one lane on the other fails the check that nothing crossed', async () => {
    const { world, a, b } = await openTwoLanes();
    const card = await askAndSend(world, a, ONE_COFFEE);
    expectNothingCrossed(world, a, b);

    // By hand: the register's bus carries the card of lane A to lane B.
    world.services.bus.card(b.cashier.lane, 'new', card);
    await world.settle();
    expect(b.cashier.card().requestId).toBe(card.requestId);
    expect(() => {
      expectNothingCrossed(world, a, b);
    }).toThrow(/things of Lane .* on the register[^]*an item on Lane .* never put there/);

    // As if the caller of lane B had heard what the caller of lane A hears.
    await a.caller.hearOut();
    expect(await a.caller.press('3')).toEqual([totalLine(TOTAL_A)]);
    expect(() => {
      expectNothingCrossed(world, a, { cashier: b.cashier, caller: a.caller });
    }).toThrow(/said to the caller[^]*an amount of Lane .* in "Your current total/);
    await expect(endStaffedTest()).rejects.toThrow(/things of Lane .* on the register of Lane/);
  });
});
