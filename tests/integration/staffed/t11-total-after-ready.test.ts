import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  ITEMS,
  REVIEW_WITHDRAWN,
  RICE_DISCOUNT,
  askAndSend,
  expectUntouched,
  markLane,
  openTwoLanes,
  reviewTotal,
  totalLine,
  type LaneMark,
  type OpeningBill,
  type Party,
  type World,
} from './helpers/index.js';

/*
 * The total after Ready was withdrawn, over whole calls (docs/TEST_PLAN.md, T11; docs/FEATURES.md
 * 7.3). The cashier approves the rice offer on a basket marked ready. The call says that the review
 * total no longer stands and leaves the new total to the outcome of the request, which waits for its
 * coalescing window. Within that window the cashier takes the discounted rice off the bill, so the
 * outcome has no discount to tell: it must still end with the total of the bill as it is then. On
 * the register only a removal takes a discount away, so "taken off again" is the rice removed and
 * scanned again. Another call is linked to lane B all the while and must hear and show nothing of it.
 */

const CONFIRMED = 'The register confirmed your request.';

/** Tea, bread and rice, one of each: 66000 paise. */
const BILL: OpeningBill = [
  { item: ITEMS.tea, quantity: 1 },
  { item: ITEMS.bread, quantity: 1 },
  { item: ITEMS.rice, quantity: 1 },
];

interface Shop {
  readonly world: World;
  readonly a: Party;
  readonly bystander: LaneMark;
}

/**
 * The rice offer approved on a basket marked ready: the line that the review total no longer stands
 * was said without the new total, and the outcome is still held.
 */
async function offerAppliedOnReady(): Promise<Shop> {
  const { world, a, b } = await openTwoLanes({ billA: BILL });
  const bystander = markLane(world, b);
  const { cashier, caller } = a;
  expect(await cashier.ready()).toEqual(APPLIED);
  expect(caller.heard()).toEqual([reviewTotal(66_000)]);
  await caller.hearOut();
  const card = await askAndSend(world, a, RICE_DISCOUNT);
  await caller.hearOut();
  expect(caller.heard()).toEqual([]);

  expect(await cashier.approve(card)).toEqual(APPLIED);
  expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: 62_000 });
  expect(cashier.card()).toMatchObject({ requestId: card.requestId, status: 'VERIFIED' });
  expect(caller.heard()).toEqual([REVIEW_WITHDRAWN]);
  return { world, a, bystander };
}

/** The window passes: the call says this outcome alone, and nothing after it has played. */
async function expectOutcome({ world, a, bystander }: Shop, line: string): Promise<void> {
  const { caller } = a;
  const { coalesceMs, alertQuietMs } = world.config.timing;
  expect(caller.heard(), 'nothing before the window has passed').toEqual([]);
  await world.pass(coalesceMs);
  expect(caller.heard()).toEqual([line]);
  await caller.hearEverythingOut();
  await world.pass(coalesceMs + alertQuietMs);
  expect(caller.heard(), 'nothing after the outcome').toEqual([]);
  expectUntouched(bystander, a);
}

describe('[T11] the rice offer approved on a basket marked ready, and the bill changes before the outcome is said', () => {
  it('[T11] the discount is taken off again, as the rice is removed and scanned again: the outcome ends with the total of the bill as it is then [EC-READY-14]', async () => {
    const shop = await offerAppliedOnReady();
    const { cashier } = shop.a;
    expect(await cashier.setQuantity(ITEMS.rice, 0)).toEqual(APPLIED);
    expect(await cashier.scan(ITEMS.rice)).toEqual(APPLIED);
    expect(cashier.line(ITEMS.rice)).toMatchObject({ quantity: 1, discountPaise: 0 });
    expect(cashier.bill().totalPaise).toBe(66_000);
    await expectOutcome(shop, `${CONFIRMED} ${totalLine(66_000)}`);
  });

  it('[T11] the rice is removed: the outcome ends with the total of the bill without it [EC-READY-14]', async () => {
    const shop = await offerAppliedOnReady();
    const { cashier } = shop.a;
    expect(await cashier.setQuantity(ITEMS.rice, 0)).toEqual(APPLIED);
    expect(cashier.quantityOf(ITEMS.rice)).toBe(0);
    expect(cashier.bill().totalPaise).toBe(26_000);
    await expectOutcome(shop, `${CONFIRMED} ${totalLine(26_000)}`);
  });
});
