import { describe, expect, it } from 'vitest';

import {
  ALREADY_ONE,
  APPLIED,
  ITEMS,
  ONE_COFFEE,
  TOTAL_A,
  TWO_PACKETS_SHOWN,
  askAndSend,
  billNowShows,
  confirmedSince,
  expectOutcomeOnce,
  expectUntouched,
  hearUntilSilent,
  markLane,
  openTwoLanes,
  totalLine,
  type LaneMark,
  type Party,
  type World,
} from './helpers/index.js';

/*
 * A request for one coffee was met, and the count of the coffee has changed since
 * (docs/FEATURES.md, section 7.4, VERIFIED; docs/EDGE_CASES.md, EC-RACE-18 and EC-FRESH-07). The
 * caller asked for one, so another count is never told as what came of the request: the call says
 * that the register confirmed it, and then how the coffee stands. Each test is a whole call on lane
 * A, with another call linked to lane B.
 */

const THREE_PACKETS_SHOWN = 'Three packets are on the register.';
const COFFEE_GONE = 'Instant coffee is no longer on the bill.';

interface Met {
  readonly world: World;
  readonly a: Party;
  readonly other: LaneMark;
}

/** The two ways the cashier meets the request, and what the caller hears of each right then. */
const BY_CARD = {
  how: 'by the approved card',
  origin: 'COMMAND',
  told: billNowShows('one packet', 90_000),
  meet: ({ cashier }: Party) => cashier.approve(),
} as const;
const BY_HAND = {
  how: 'by hand',
  origin: 'MANUAL',
  told: ALREADY_ONE,
  meet: ({ cashier }: Party) => cashier.setQuantity(ITEMS.coffee, 1),
} as const;

type Way = typeof BY_CARD | typeof BY_HAND;

/** Two linked lanes, and on lane A the request for one coffee, just met. Nothing is said of it yet. */
async function openWithMet({ meet, origin }: Way): Promise<Met> {
  const { world, a, b } = await openTwoLanes();
  const other = markLane(world, b);
  await askAndSend(world, a, ONE_COFFEE);
  await a.caller.hearOut();
  expect(await meet(a)).toEqual(APPLIED);
  expect(a.cashier.card()).toMatchObject({ status: 'VERIFIED', origin });
  expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
  return { world, a, other };
}

/** As `openWithMet`, and the caller has heard the outcome to its end, in the words for one packet. */
async function openWithTold(way: Way): Promise<Met> {
  const met = await openWithMet(way);
  await expectOutcomeOnce(met.world, met.a, way.told);
  return met;
}

/** What is playing is heard out, and nothing follows it but what is read of the bill. */
async function expectSilence({ world, a: { caller } }: Met): Promise<void> {
  await hearUntilSilent(world, caller);
  expect(caller.heard(), 'nothing more is said').toEqual([]);
}

/** One more coffee is scanned: a change nobody asked to hear of. */
async function scanCoffee({ a: { cashier } }: Met, count: number): Promise<void> {
  expect(await cashier.scan(ITEMS.coffee)).toEqual(APPLIED);
  expect(cashier.quantityOf(ITEMS.coffee)).toBe(count);
}

/** The request is as it was closed, whatever happened to the line since. */
function expectStillMet({ a }: Met, { origin }: Way): void {
  expect(a.cashier.cards()).toHaveLength(1);
  expect(a.cashier.card()).toMatchObject({ status: 'VERIFIED', origin, actions: [] });
}

describe('[T10] the count has changed since the caller was told', () => {
  it('[T10] met by hand, then another packet scanned: 6 says that the request was confirmed and that two are on the register, with no total, and 7 says it again as the bill stands then', async () => {
    const met = await openWithTold(BY_HAND);
    const { caller } = met.a;
    await scanCoffee(met, 2);
    await expectSilence(met);
    expect(await caller.press('6')).toEqual([confirmedSince(TWO_PACKETS_SHOWN)]);
    await expectSilence(met);
    expect(await caller.press('7')).toEqual([confirmedSince(TWO_PACKETS_SHOWN)]);
    await expectSilence(met);

    // Scanned under that answer: the packet is read right after it, and is what 7 says from then on.
    expect(await caller.press('7')).toEqual([confirmedSince(TWO_PACKETS_SHOWN)]);
    await scanCoffee(met, 3);
    expect(await caller.press('7')).toEqual([confirmedSince(THREE_PACKETS_SHOWN)]);
    await expectSilence(met);
    expectStillMet(met, BY_HAND);
    expectUntouched(met.other, met.a);
  });

  it.each([
    {
      way: BY_CARD,
      how: BY_CARD.how,
      total: 'the total',
      line: confirmedSince(COFFEE_GONE, 66_000),
    },
    {
      way: BY_HAND,
      how: BY_HAND.how,
      total: 'no total',
      line: confirmedSince(COFFEE_GONE),
    },
  ])(
    '[T10] met $how, then the coffee set to zero by hand: 6 says that the request was confirmed and that the coffee is no longer on the bill, with $total',
    async ({ way, line }) => {
      const met = await openWithTold(way);
      const { cashier, caller } = met.a;
      expect(await cashier.setQuantity(ITEMS.coffee, 0)).toEqual(APPLIED);
      expect(cashier.bill().totalPaise).toBe(66_000);
      await expectSilence(met);
      expect(await caller.press('6')).toEqual([line]);
      await expectSilence(met);
      expectStillMet(met, way);
      expectUntouched(met.other, met.a);
    },
  );

  it.each([BY_CARD, BY_HAND])(
    '[T10] met $how, then the count changed and set back to one: 6 says what was said at first',
    async (way) => {
      const met = await openWithTold(way);
      const { cashier, caller } = met.a;
      await scanCoffee(met, 2);
      await expectSilence(met);
      expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
      expect(cashier.bill().totalPaise).toBe(90_000);
      await expectSilence(met);
      expect(await caller.press('6')).toEqual([way.told]);
      await expectSilence(met);
      expectStillMet(met, way);
      expectUntouched(met.other, met.a);
    },
  );

  it('[T10] met by the approved card, then the coffee removed and two packets scanned again: 6 says that it was removed and added again, with the count and the total, and ties neither to the request', async () => {
    const met = await openWithTold(BY_CARD);
    const { cashier, caller } = met.a;
    expect(await cashier.setQuantity(ITEMS.coffee, 0)).toEqual(APPLIED);
    await scanCoffee(met, 1);
    await scanCoffee(met, 2);
    await expectSilence(met);
    expect(await caller.press('6')).toEqual([
      `Instant coffee was removed and added again. ${TWO_PACKETS_SHOWN} ${totalLine(TOTAL_A)}`,
    ]);
    await expectSilence(met);
    expectStillMet(met, BY_CARD);
    expectUntouched(met.other, met.a);
  });
});

describe('[T09] the count changes before or while the caller is told', () => {
  it('[T09] met by hand and another packet scanned before the caller is told: the outcome, said once, is that the request was confirmed and that two are on the register', async () => {
    const met = await openWithMet(BY_HAND);
    const { world, a, other } = met;
    const instant = world.scheduler.now();
    await scanCoffee(met, 2);
    expect(world.scheduler.now(), 'inside the coalescing window').toBe(instant);
    await expectOutcomeOnce(world, a, confirmedSince(TWO_PACKETS_SHOWN));
    expectStillMet(met, BY_HAND);
    expectUntouched(other, a);
  });

  it.each([
    {
      way: BY_CARD,
      how: BY_CARD.how,
      gives: 'the count and the total',
      said: confirmedSince(TWO_PACKETS_SHOWN, TOTAL_A),
      corrected: `Instant coffee. ${THREE_PACKETS_SHOWN} ${totalLine(138_000)}`,
    },
    {
      way: BY_HAND,
      how: BY_HAND.how,
      gives: 'the count alone',
      said: confirmedSince(TWO_PACKETS_SHOWN),
      corrected: `Instant coffee. ${THREE_PACKETS_SHOWN}`,
    },
  ])(
    '[T09] met $how, and a third packet scanned while the caller hears that two are on the register: one correction gives $gives as the bill shows it then [EC-FRESH-07]',
    async ({ way, said, corrected }) => {
      const met = await openWithTold(way);
      const { caller } = met.a;
      await scanCoffee(met, 2);
      await expectSilence(met);
      expect(await caller.press('6')).toEqual([said]);
      expect(caller.playing()).toEqual([said]);
      await scanCoffee(met, 3);
      expect(caller.heard(), 'nothing in the instant of the change').toEqual([]);
      await caller.hearEverythingOut();
      expect(caller.heard(), 'one correction').toEqual([corrected]);
      await expectSilence(met);
      expectStillMet(met, way);
      expectUntouched(met.other, met.a);
    },
  );
});
