import type { CommandResult, ServerEvent } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  CHECKOUT_COMPLETED,
  ITEMS,
  LANE_CANCELLED,
  LANE_RESET,
  NO_REQUEST_SENT,
  ONE_COFFEE,
  REVIEW_WITHDRAWN,
  TWO_PACKETS_SHOWN,
  askAndSend,
  billNowShows,
  declined,
  endBlocked,
  expectOutcomeOnce,
  expectUntouched,
  hearUntilSilent,
  markLane,
  noLongerReady,
  openTwoLanes,
  readyBlocked,
  reviewTotal,
  reviewWithdrawn,
  type LaneMark,
  type Party,
  type World,
} from './helpers/index.js';

/*
 * End does what its button said when it was pressed, or nothing (docs/TEST_PLAN.md, T11;
 * docs/FEATURES.md 7.3). The button completes the checkout on a basket marked ready and cancels the
 * lane on one that is not, so End names the state it was pressed in, and one that arrives after the
 * state has changed is refused. `commands.end()` is the End the screen would send at that moment: a
 * test takes it first, sends the command that changes the state, and then sends the End it took.
 * Another call is linked to lane B all the while and must hear and show nothing of it.
 */

const refused = (reason: string) => ({ outcome: 'rejected', reason }) as CommandResult;
const STALE_VERSION = refused('staleVersion');
const REQUEST_OPEN = refused('requestOpen');

interface Shop {
  readonly world: World;
  readonly a: Party;
  readonly bystander: LaneMark;
}

/** Two linked lanes. Lane A holds the sample bill, 114000 paise, and is not marked ready. */
async function openShop(): Promise<Shop> {
  const { world, a, b } = await openTwoLanes();
  return { world, a, bystander: markLane(world, b) };
}

/** The cashier marks the basket ready, and the caller hears the review total of it to its end. */
async function markReady({ a }: Shop, totalPaise: number): Promise<void> {
  expect(await a.cashier.ready()).toEqual(APPLIED);
  expect(a.caller.heard()).toEqual([reviewTotal(totalPaise)]);
  await a.caller.hearOut();
  expect(a.caller.heard()).toEqual([]);
  expect(a.cashier.bill()).toMatchObject({ state: 'READY', totalPaise });
}

/** The caller sends the request for one coffee and hears out what is said of the sending. */
async function sendOneCoffee({ world, a }: Shop) {
  const card = await askAndSend(world, a, ONE_COFFEE);
  expect(card.status).toBe('DELIVERED');
  await a.caller.hearOut();
  expect(a.caller.heard()).toEqual([]);
  return card;
}

/**
 * What is playing is heard out, half a minute passes, and nothing is said or changed by itself, but
 * for what is read of the bill.
 */
async function expectNothingLater({ world, a }: Shop): Promise<void> {
  const { caller, cashier } = a;
  const bill = cashier.bill();
  const cards = cashier.cards();
  await hearUntilSilent(world, caller);
  await world.pass(30_000);
  expect(caller.heard(), 'nothing more is said').toEqual([]);
  expect(caller.ended(), 'the call goes on').toBe(false);
  expect(cashier.bill()).toEqual(bill);
  expect(cashier.cards()).toEqual(cards);
}

/** The cashier presses End as the screen shows it now; the call says this line alone and ends. */
async function expectEndSays({ a }: Shop, line: string): Promise<void> {
  expect(await a.cashier.end()).toEqual(APPLIED);
  expect(a.caller.heard()).toEqual([line]);
  await a.caller.hearOut();
  expect(a.caller.heard()).toEqual([]);
  expect(a.caller.ended()).toBe(true);
  expect(a.cashier.bill().state).toBe('CLOSED');
}

describe('[T11] End pressed to complete the checkout, behind an edit', () => {
  it('[T11] the edit is made and End is refused: the caller hears the new total and no end of the checkout, and stays linked; End pressed again, now to cancel the lane, cancels it [EC-READY-05, EC-READY-08]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier, caller } = a;
    await markReady(shop, 114_000);

    const end = cashier.commands.end();
    const edit = cashier.post(cashier.commands.scan(ITEMS.bread));
    const pressed = cashier.post(end);
    expect([await edit.done(), await pressed.done()]).toEqual([APPLIED, STALE_VERSION]);
    await world.settle();
    expect(caller.heard()).toEqual([reviewWithdrawn(124_000)]);
    expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: 124_000 });
    await expectNothingLater(shop);
    expect(await caller.press('6'), 'the call is still linked').toEqual([NO_REQUEST_SENT]);
    await caller.hearOut();

    await expectEndSays(shop, LANE_CANCELLED);
    expectUntouched(bystander, a);
  });

  it('[T11] the same while the register is slow to make the edit: End waits behind it and is refused; after the next Ready, End pressed again completes the checkout [EC-READY-05, EC-READY-06, EC-READY-07]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier, caller } = a;
    await markReady(shop, 114_000);

    const end = cashier.commands.end();
    world.setCommitFault(cashier, { kind: 'delay', delayMs: 1_000 });
    const edit = cashier.post(cashier.commands.setQuantity(ITEMS.coffee, 1));
    const pressed = cashier.post(end);
    await world.settle();
    world.clearFaults(cashier);
    expect([edit.result(), pressed.result()], 'both wait').toEqual([null, null]);
    expect(cashier.bill().state, 'as it was when End was pressed').toBe('READY');
    await world.pass(1_000);
    expect([edit.result(), pressed.result()]).toEqual([APPLIED, STALE_VERSION]);
    expect(caller.heard()).toEqual([reviewWithdrawn(90_000)]);
    expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: 90_000 });
    // Pressed over it: the coffee is read after it, and is what 7 says from then on.
    expect(await caller.press('7'), 'the call is still linked').toEqual([noLongerReady(90_000)]);
    await expectNothingLater(shop);

    await markReady(shop, 90_000);
    await expectEndSays(shop, CHECKOUT_COMPLETED);
    expectUntouched(bystander, a);
  });
});

describe('[T11] End pressed to cancel the lane, behind Ready', () => {
  it('[T11] the basket is marked ready and End is refused: the caller hears the review total alone, which stands; End pressed again, now to complete the checkout, completes it [EC-READY-04, EC-READY-07]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier, caller } = a;

    const end = cashier.commands.end();
    const ready = cashier.post(cashier.commands.ready());
    const pressed = cashier.post(end);
    expect([await ready.done(), await pressed.done()]).toEqual([APPLIED, STALE_VERSION]);
    await world.settle();
    expect(caller.heard()).toEqual([reviewTotal(114_000)]);
    expect(cashier.bill()).toMatchObject({ state: 'READY', totalPaise: 114_000 });
    await expectNothingLater(shop);
    expect(await caller.press('7'), 'the review total stands').toEqual([reviewTotal(114_000)]);
    await caller.hearOut();

    await expectEndSays(shop, CHECKOUT_COMPLETED);
    expectUntouched(bystander, a);
  });

  it('[T11] the same with both waiting behind a slow scan: the state that counts is the one End finds in its turn, not the one it arrived in [EC-READY-04, EC-READY-07]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier, caller } = a;

    const end = cashier.commands.end();
    world.setCommitFault(cashier, { kind: 'delay', delayMs: 1_000 });
    const scan = cashier.post(cashier.commands.scan(ITEMS.tea));
    const ready = cashier.post(cashier.commands.ready());
    const pressed = cashier.post(end);
    await world.settle();
    world.clearFaults(cashier);
    const results = () => [scan.result(), ready.result(), pressed.result()];
    expect(results(), 'all three wait').toEqual([null, null, null]);
    expect(cashier.bill().state, 'as it was when End was pressed').toBe('SCANNING');
    await world.pass(1_000);
    expect(results()).toEqual([APPLIED, APPLIED, STALE_VERSION]);
    expect(caller.heard()).toEqual([reviewTotal(130_000)]);
    expect(cashier.bill()).toMatchObject({ state: 'READY', totalPaise: 130_000 });
    await expectNothingLater(shop);

    await expectEndSays(shop, CHECKOUT_COMPLETED);
    expectUntouched(bystander, a);
  });
});

describe('[T11] End pressed in another state, with a request open', () => {
  it('[T11] pressed to complete the checkout, behind an edit: it is refused for the state, the caller hears of the edit alone, and the request stays open and can be approved [EC-READY-12, EC-READY-13]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier, caller } = a;
    await markReady(shop, 114_000);
    const card = await sendOneCoffee(shop);
    expect(cashier.bill().state).toBe('READY');

    const end = cashier.commands.end();
    const edit = cashier.post(cashier.commands.scan(ITEMS.bread));
    const pressed = cashier.post(end);
    expect([await edit.done(), await pressed.done()]).toEqual([APPLIED, STALE_VERSION]);
    await world.settle();
    expect(caller.heard()).toEqual([reviewWithdrawn(124_000)]);
    expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: 124_000 });
    expect(cashier.cards()).toEqual([card]);
    await expectNothingLater(shop);

    expect(await cashier.approve(card)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 100_000));
    expect(cashier.card()).toMatchObject({ requestId: card.requestId, status: 'VERIFIED' });
    expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: 100_000 });
    expectUntouched(bystander, a);
  });

  it('[T11] pressed to cancel the lane on a screen from before Ready: it is refused for the state, not for the request, and the call is sent nothing; the first End pressed to complete the checkout is the one the caller is told of [EC-READY-12, EC-READY-13]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier, caller } = a;
    const end = cashier.commands.end();
    await markReady(shop, 114_000);
    const card = await sendOneCoffee(shop);
    const bill = cashier.bill();
    const sentToCall = caller.relay.messages().length;
    const sentToRegister = cashier.received().length;

    const pressed = cashier.post(end);
    expect(await pressed.done()).toEqual(STALE_VERSION);
    await world.settle();
    expect(caller.relay.messages().slice(sentToCall), 'sent to the call').toEqual([]);
    expect(
      cashier
        .received()
        .slice(sentToRegister)
        .map(({ frame }) => frame),
      'sent to the register',
    ).toEqual([{ type: 'Ack', actionId: pressed.actionId, result: STALE_VERSION }]);
    expect(cashier.bill()).toEqual(bill);
    expect(cashier.cards()).toEqual([card]);
    await expectNothingLater(shop);

    expect(await cashier.end()).toEqual(REQUEST_OPEN);
    expect(caller.heard()).toEqual([endBlocked('instant coffee')]);
    await caller.hearOut();
    expect(await cashier.decline(card)).toEqual(APPLIED);
    expect(caller.heard()).toEqual([declined('instant coffee', TWO_PACKETS_SHOWN)]);
    await caller.hearOut();
    await expectEndSays(shop, CHECKOUT_COMPLETED);
    expectUntouched(bystander, a);
  });
});

describe('[T11] which reason an End is refused for', () => {
  it('[T11] an End of the basket before Reset is refused for its generation, whichever state it was pressed in, and the new basket stays open [EC-READY-10]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier, caller } = a;
    const toCancel = cashier.commands.end();
    await markReady(shop, 114_000);
    const toComplete = cashier.commands.end();
    expect(await cashier.reset()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([LANE_RESET]);
    await caller.hearOut();
    const fresh = cashier.bill();
    expect(fresh).toMatchObject({ state: 'SCANNING', lines: [] });

    // The new basket is SCANNING: the first names another state, the second the same one.
    expect(await cashier.act(toComplete)).toEqual(refused('staleGeneration'));
    expect(await cashier.act(toCancel)).toEqual(refused('staleGeneration'));
    await world.pass(10_000);
    expect(cashier.bill()).toEqual(fresh);
    expect(caller.heard()).toEqual([]);
    expectUntouched(bystander, a);
  });

  it('[T11] on a basket that End has closed, another End is refused because it is closed, whichever state it was pressed in [EC-READY-07]', async () => {
    const shop = await openShop();
    const { a, bystander } = shop;
    const { cashier, caller } = a;
    const toCancel = cashier.commands.end();
    await markReady(shop, 114_000);
    const toComplete = cashier.commands.end();
    await expectEndSays(shop, CHECKOUT_COMPLETED);
    const closed = cashier.bill();

    expect(await cashier.act(toCancel)).toEqual(refused('basketClosed'));
    expect(await cashier.act(toComplete)).toEqual(refused('basketClosed'));
    expect(cashier.bill()).toEqual(closed);
    expect(caller.heard()).toEqual([]);
    expectUntouched(bystander, a);
  });
});

describe('[T11] what End does in the state it was pressed in', () => {
  it('[T11] after a Ready that an open request blocked, the basket is still being scanned: an End from before it cancels the lane and the request with it [EC-READY-01, EC-READY-08]', async () => {
    const shop = await openShop();
    const { a, bystander } = shop;
    const { cashier, caller } = a;
    const card = await sendOneCoffee(shop);

    const end = cashier.commands.end();
    expect(await cashier.ready()).toEqual(REQUEST_OPEN);
    expect(caller.heard()).toEqual([readyBlocked('instant coffee')]);
    await caller.hearOut();
    expect(await cashier.act(end)).toEqual(APPLIED);
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([
      'Your request was cancelled, because the checkout was cancelled.',
      LANE_CANCELLED,
    ]);
    expect(caller.ended()).toBe(true);
    expect(cashier.card()).toMatchObject({
      requestId: card.requestId,
      status: 'EXPIRED',
      expiredReason: 'laneCancelled',
      actions: [],
    });
    expect(cashier.bill()).toMatchObject({ state: 'CLOSED', totalPaise: 114_000 });
    expectUntouched(bystander, a);
  });

  it('[T11] on a basket marked ready while an approved change is being written, End is refused as it is pressed and told once, and it has no effect when the change is made [EC-READY-13, EC-READY-14]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier, caller } = a;
    await markReady(shop, 114_000);
    const card = await sendOneCoffee(shop);
    world.setCommitFault(cashier, { kind: 'delay', delayMs: 1_500 });
    expect(await cashier.approve(card)).toEqual(APPLIED);
    world.clearFaults(cashier);
    expect(cashier.card().status).toBe('APPROVED_PENDING');

    // No time passes between the two presses and their answers: the change is not made yet.
    expect(await cashier.end()).toEqual(REQUEST_OPEN);
    expect(caller.heard()).toEqual([endBlocked('instant coffee')]);
    expect(await cashier.end()).toEqual(REQUEST_OPEN);
    expect(caller.heard()).toEqual([]);
    expect(cashier.card().status).toBe('APPROVED_PENDING');
    expect(cashier.bill()).toMatchObject({ state: 'READY', totalPaise: 114_000 });

    await world.pass(1_500);
    expect(cashier.card()).toMatchObject({ requestId: card.requestId, status: 'VERIFIED' });
    await world.pass(world.config.timing.coalesceMs);
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([REVIEW_WITHDRAWN, billNowShows('one packet', 90_000)]);
    expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: 90_000 });
    await expectNothingLater(shop);
    expectUntouched(bystander, a);
  });
});

describe('[T11] the state on the wire', () => {
  const ACTION = 'a' + '1'.repeat(32);

  /** Sends an End written out by hand and gives every frame the register was sent for it. */
  async function sendEnd({ world, a }: Shop, fields: object): Promise<ServerEvent[]> {
    const { cashier } = a;
    const before = cashier.received().length;
    const { generation } = cashier.bill();
    cashier.sendRaw(JSON.stringify({ type: 'End', actionId: ACTION, generation, ...fields }));
    await world.settle();
    return cashier
      .received()
      .slice(before)
      .map(({ frame }) => frame);
  }

  it.each([
    { named: 'no state', fields: {} },
    { named: 'the state CLOSED', fields: { state: 'CLOSED' } },
    { named: 'a state there is not', fields: { state: 'DONE' } },
  ])(
    '[T11] an End with $named is not a command: it gets an error and no answer, and changes nothing, before Ready and after it',
    async ({ fields }) => {
      const shop = await openShop();
      const { a, bystander } = shop;
      const { cashier, caller } = a;
      const INVALID = [{ type: 'Error', reason: 'invalidMessage' }];

      const scanning = cashier.bill();
      expect(await sendEnd(shop, fields)).toEqual(INVALID);
      expect(cashier.bill()).toEqual(scanning);
      expect(caller.heard()).toEqual([]);

      await markReady(shop, 114_000);
      const ready = cashier.bill();
      expect(await sendEnd(shop, fields)).toEqual(INVALID);
      expect(cashier.bill()).toEqual(ready);
      await expectNothingLater(shop);
      expectUntouched(bystander, a);
    },
  );

  it.each([
    { state: 'SCANNING', other: 'READY', line: LANE_CANCELLED },
    { state: 'READY', other: 'SCANNING', line: CHECKOUT_COMPLETED },
  ])(
    '[T11] on a $state basket, an End with the state $other is refused, and the same End with the state $state is taken',
    async ({ state, other, line }) => {
      const shop = await openShop();
      const { a, bystander } = shop;
      const { cashier, caller } = a;
      if (state === 'READY') await markReady(shop, 114_000);
      const bill = cashier.bill();
      expect(bill.state).toBe(state);

      const wrong = { actionId: 'a' + '2'.repeat(32), state: other };
      expect(await sendEnd(shop, wrong)).toEqual([
        { type: 'Ack', actionId: wrong.actionId, result: STALE_VERSION },
      ]);
      expect(cashier.bill()).toEqual(bill);
      expect(caller.heard()).toEqual([]);

      expect(await sendEnd(shop, { state })).toContainEqual({
        type: 'Ack',
        actionId: ACTION,
        result: APPLIED,
      });
      expect(caller.heard()).toEqual([line]);
      await caller.hearOut();
      expect(caller.ended()).toBe(true);
      expect(cashier.bill().state).toBe('CLOSED');
      expectUntouched(bystander, a);
    },
  );
});
