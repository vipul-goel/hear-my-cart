import type { CommandResult, RequestCard } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import {
  APPLIED,
  CHECKOUT_COMPLETED,
  DISCUSS_LINE,
  ITEMS,
  LANE_CANCELLED,
  NO_BREAD,
  ONE_COFFEE,
  RICE_DISCOUNT,
  TWO_PACKETS_SHOWN,
  askAndSend,
  billNowShows,
  declined,
  endBlocked,
  expectOutcomeOnce,
  expectUntouched,
  expired,
  hearUntilSilent,
  markLane,
  openTwoLanes,
  plainAnswer,
  readyBlocked,
  type LaneMark,
  type Party,
  type SpokenRequest,
  type World,
} from './helpers/index.js';

/*
 * Ready, End, the two minutes a request has, and edits after Ready, over whole calls
 * (docs/TEST_PLAN.md, T11). The call of lane B is linked all the while and must hear and show
 * nothing of it.
 */

/** The one sentence of a call that may name payment: the warning in the welcome, its first line. */
const PAYMENT_WARNING = 'Please do not say personal or payment details on this call.';
const PAYMENT_WORDS =
  /\b(?:(?:un|pre)?paid|pay|pays|paying|payable|payments?|receipts?|cash|charged?|transactions?)\b/i;

/** No line of these calls, each given whole, names payment, but for the welcome's own warning. */
function expectNoPaymentNamed(calls: readonly (readonly string[])[]): void {
  for (const lines of calls) {
    expect(lines[0], 'a call starts with the welcome').toContain(PAYMENT_WARNING);
    const said = lines.map((line, index) =>
      index === 0 ? line.replace(PAYMENT_WARNING, '') : line,
    );
    expect(
      said.filter((line) => PAYMENT_WORDS.test(line)),
      'lines that name payment',
    ).toEqual([]);
  }
}

const opened: World[] = [];

afterEach(() => {
  const worlds = opened.splice(0);
  expect(worlds.length, 'the test opened its world with openShop').toBeGreaterThan(0);
  for (const world of worlds) {
    expectNoPaymentNamed(world.callers().map((caller) => caller.lines()));
  }
});

interface Shop {
  readonly world: World;
  readonly a: Party;
  /** Lane B and its linked call, marked before anything happened on lane A. */
  readonly bystander: LaneMark;
}

async function openShop(): Promise<Shop> {
  const { world, a, b } = await openTwoLanes();
  opened.push(world);
  return { world, a, bystander: markLane(world, b) };
}

/** Sends the request and hears out what is said of the sending. */
async function send(world: World, party: Party, request: SpokenRequest): Promise<RequestCard> {
  const card = await askAndSend(world, party, request);
  expect(card.status).toBe('DELIVERED');
  await party.caller.hearOut();
  expect(party.caller.heard()).toEqual([]);
  return card;
}

/** What is playing is heard out, and nothing follows it but what is read of the bill. */
async function expectSilence(world: World, { caller }: Party): Promise<void> {
  await hearUntilSilent(world, caller);
  expect(caller.heard(), 'nothing more is said').toEqual([]);
}

const REQUEST_OPEN: CommandResult = { outcome: 'rejected', reason: 'requestOpen' };

/* The review total as the call says it, each count and total written out by hand. */
const REVIEW_1140 =
  'Your basket is marked ready for checkout. Four different items are on your bill, five units in all. Your current total is one thousand one hundred forty rupees. Shall I read every item?';
const REVIEW_900 =
  'Your basket is marked ready for checkout. Four different items are on your bill, one of each. Your current total is nine hundred rupees. Shall I read every item?';
const REVIEW_1240 =
  'Your basket is marked ready for checkout. Four different items are on your bill, six units in all. Your current total is one thousand two hundred forty rupees. Shall I read every item?';

describe('[T11] Ready while a request is open', () => {
  it('[T11] Ready is refused while a request is open and its reason is told once; once the request has closed, Ready works and the review total is the total of the bill, and 7 says it again [EC-READY-01, EC-READY-02, EC-READY-04]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier, caller } = a;
    const card = await send(world, a, ONE_COFFEE);

    expect(await cashier.ready()).toEqual(REQUEST_OPEN);
    expect(caller.heard()).toEqual([readyBlocked('instant coffee')]);
    await expectSilence(world, a);
    expect(await cashier.ready()).toEqual(REQUEST_OPEN);
    await expectSilence(world, a);
    expect(cashier.bill().state).toBe('SCANNING');
    expect(cashier.card()).toEqual(card);

    expect(await cashier.approve(card)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([REVIEW_900]);
    await expectSilence(world, a);
    expect(cashier.bill()).toMatchObject({ state: 'READY', totalPaise: 90_000 });
    expect(await caller.press('7')).toEqual([REVIEW_900]);
    expectUntouched(bystander, a);
  });

  it('[T11] the reason for a refused Ready is told once for each request: the next open request has its own [EC-READY-01, EC-READY-02]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier, caller } = a;
    await send(world, a, ONE_COFFEE);
    expect(await cashier.ready()).toEqual(REQUEST_OPEN);
    expect(caller.heard()).toEqual([readyBlocked('instant coffee')]);
    await caller.hearOut();
    expect(await cashier.decline()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([declined('instant coffee', TWO_PACKETS_SHOWN)]);
    await caller.hearOut();

    await send(world, a, NO_BREAD);
    expect(await cashier.ready()).toEqual(REQUEST_OPEN);
    expect(caller.heard()).toEqual([readyBlocked('bread')]);
    await expectSilence(world, a);
    expect(await cashier.ready()).toEqual(REQUEST_OPEN);
    await expectSilence(world, a);
    expect(cashier.bill().state).toBe('SCANNING');
    expectUntouched(bystander, a);
  });
});

describe('[T11] the two minutes a request has', () => {
  it('[T11] a request nobody decided expires 120 seconds after it was sent and not 1 ms before: the card has no control left, late clicks change nothing, and the caller hears why and can send a fresh one [EC-APPR-19, EC-RACE-16]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier, caller } = a;
    const card = await askAndSend(world, a, ONE_COFFEE);
    // The time has not moved since the 1 that sent it.
    const sentAt = world.scheduler.now();
    await caller.hearOut();
    const bill = cashier.bill();
    const writes = cashier.writes().length;

    await world.passUntil(sentAt + 119_999);
    expect(caller.heard()).toEqual([]);
    expect(cashier.card()).toEqual(card);
    await world.pass(1);
    expect(caller.heard()).toEqual([
      'Your request for instant coffee expired before the cashier acted on it. You can make a new request.',
    ]);
    const closed = cashier.card();
    expect(closed).toMatchObject({
      requestId: card.requestId,
      status: 'EXPIRED',
      expiredReason: 'timeout',
      actions: [],
    });

    // A tab that still shows the card as it was, and a click on the card as it is now.
    for (const late of [card, closed]) {
      expect((await cashier.approve(late)).outcome).toBe('rejected');
      expect((await cashier.discuss(late)).outcome).toBe('rejected');
      expect((await cashier.decline(late)).outcome).toBe('rejected');
    }
    await expectSilence(world, a);
    expect(cashier.card()).toEqual(closed);
    expect(cashier.bill()).toEqual(bill);
    expect(cashier.writes()).toHaveLength(writes);

    const fresh = await send(world, a, ONE_COFFEE);
    expect(fresh.requestId).not.toBe(card.requestId);
    expect(await cashier.approve(fresh)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expectUntouched(bystander, a);
  });

  it('[T11] Check with shopper at 100 seconds gives a request no more time: it expires 120 seconds after it was sent [EC-APPR-10]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier, caller } = a;
    await askAndSend(world, a, ONE_COFFEE);
    const sentAt = world.scheduler.now();
    await caller.hearOut();

    await world.passUntil(sentAt + 100_000);
    expect(await cashier.discuss()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([DISCUSS_LINE]);
    await caller.hearOut();
    const discussed = cashier.card();
    expect(discussed.status).toBe('DISCUSS');
    await world.passUntil(sentAt + 119_999);
    expect(caller.heard()).toEqual([]);
    expect(cashier.card()).toEqual(discussed);
    await world.pass(1);
    expect(caller.heard()).toEqual([expired('instant coffee')]);
    expect(cashier.card()).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'timeout',
      actions: [],
    });
    expect((await cashier.approve(discussed)).outcome).toBe('rejected');
    await expectSilence(world, a);
    expect(cashier.bill().totalPaise).toBe(114_000);
    expectUntouched(bystander, a);
  });
});

describe('[T11] an edit after Ready', () => {
  it('[T11] a scan after Ready puts the basket back to scanning and withdraws the review total: the caller hears the new total, also on 7, and the next Ready reviews the new total [EC-READY-05, EC-READY-06]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier, caller } = a;
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([REVIEW_1140]);
    await expectSilence(world, a);

    expect(await cashier.scan(ITEMS.bread)).toEqual(APPLIED);
    expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: 124_000 });
    expect(caller.heard()).toEqual([
      'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is one thousand two hundred forty rupees.',
    ]);
    // Pressed over it: the bread is read after it, and is what 7 says from then on.
    expect(await caller.press('7')).toEqual([
      'Your basket is no longer marked ready. Your current total is one thousand two hundred forty rupees. Shall I read every item?',
    ]);
    await expectSilence(world, a);

    expect(await cashier.ready()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([REVIEW_1240]);
    await expectSilence(world, a);
    expect(cashier.bill().state).toBe('READY');
    expect(caller.lines().filter((line) => line === REVIEW_1140)).toHaveLength(1);
    expectUntouched(bystander, a);
  });

  it('[T11] coffee set to one by hand on a basket marked ready, with the request for one open: the line that the review total no longer stands gives the new total, as "Your bill already shows one." after it gives none [EC-READY-05, EC-RACE-01]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier, caller } = a;
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([REVIEW_1140]);
    await caller.hearOut();
    const card = await send(world, a, ONE_COFFEE);
    expect(cashier.bill().state).toBe('READY');

    expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: 90_000 });
    expect(cashier.card()).toMatchObject({
      requestId: card.requestId,
      status: 'VERIFIED',
      origin: 'MANUAL',
    });
    await world.pass(world.config.timing.coalesceMs);
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([
      'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is nine hundred rupees.',
      'Your bill already shows one.',
    ]);
    await expectSilence(world, a);
    expectUntouched(bystander, a);
  });

  it.each([
    {
      named: 'a removal',
      request: NO_BREAD,
      total: 104_000,
      outcome: 'Bread is no longer on your bill. Your current total is one thousand forty rupees.',
    },
    {
      named: 'the rice offer',
      request: RICE_DISCOUNT,
      total: 110_000,
      outcome:
        'Your bill now shows a discount of forty rupees on rice. Your current total is one thousand one hundred rupees.',
    },
  ])(
    '[T11] $named approved on a basket marked ready: the total is said once, at the end of the outcome, and not in the line that the review total no longer stands [EC-READY-14]',
    async ({ request, total, outcome }) => {
      const { world, a, bystander } = await openShop();
      const { cashier, caller } = a;
      expect(await cashier.ready()).toEqual(APPLIED);
      expect(caller.heard()).toEqual([REVIEW_1140]);
      await caller.hearOut();
      const card = await send(world, a, request);

      expect(await cashier.approve(card)).toEqual(APPLIED);
      expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: total });
      await world.pass(world.config.timing.coalesceMs);
      await caller.hearEverythingOut();
      expect(caller.heard()).toEqual([
        'Your basket changed after it was marked ready, so the earlier review total no longer stands.',
        outcome,
      ]);
      await expectSilence(world, a);
      expectUntouched(bystander, a);
    },
  );
});

describe('[T11] End', () => {
  it('[T11] End on a basket marked ready says the closing words and ends the call, and neither it nor a question about paying is answered with a payment [EC-READY-07, EC-READY-09]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier, caller } = a;
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([REVIEW_1140]);
    await caller.hearOut();
    world.model.whenAsked('Have I paid?', plainAnswer({ kind: 'unsupported' }));
    expect(await caller.say('Have I paid?')).toEqual([
      "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.",
    ]);
    await caller.hearOut();

    expect(await cashier.end()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([CHECKOUT_COMPLETED]);
    await caller.hearOut();
    expect(caller.ended()).toBe(true);
    expect(caller.heard()).toEqual([]);
    expect(cashier.bill()).toMatchObject({ state: 'CLOSED', totalPaise: 114_000 });
    expectUntouched(bystander, a);
  });

  it('[T11] a request sent after Ready leaves the basket ready and blocks End, which is told once; applying it withdraws the review total, and after the next Ready the checkout can end [EC-READY-12, EC-READY-13, EC-READY-14]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier, caller } = a;
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([REVIEW_1140]);
    await caller.hearOut();
    const card = await send(world, a, ONE_COFFEE);
    expect(cashier.bill().state).toBe('READY');

    expect(await cashier.end()).toEqual(REQUEST_OPEN);
    expect(caller.heard()).toEqual([endBlocked('instant coffee')]);
    await expectSilence(world, a);
    expect(await cashier.end()).toEqual(REQUEST_OPEN);
    await expectSilence(world, a);
    expect(caller.ended()).toBe(false);
    expect(cashier.bill().state).toBe('READY');
    expect(cashier.card()).toEqual(card);

    expect(await cashier.approve(card)).toEqual(APPLIED);
    expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: 90_000 });
    await world.pass(world.config.timing.coalesceMs);
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([
      'Your basket changed after it was marked ready, so the earlier review total no longer stands.',
      'Your bill now shows one packet. Your current total is nine hundred rupees.',
    ]);
    await expectSilence(world, a);

    expect(await cashier.ready()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([REVIEW_900]);
    await caller.hearOut();
    expect(await cashier.end()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([CHECKOUT_COMPLETED]);
    await caller.hearOut();
    expect(caller.ended()).toBe(true);
    expect(cashier.bill().state).toBe('CLOSED');
    expectUntouched(bystander, a);
  });

  it('[T11] End before Ready with a request open cancels the checkout: the request expires as cancelled with no control left, and the caller is not told that the bill was reviewed [EC-READY-08]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier, caller } = a;
    const card = await send(world, a, ONE_COFFEE);
    expect(await cashier.end()).toEqual(APPLIED);
    expect(cashier.card()).toMatchObject({
      requestId: card.requestId,
      status: 'EXPIRED',
      expiredReason: 'laneCancelled',
      actions: [],
    });
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([
      'Your request was cancelled, because the checkout was cancelled.',
      LANE_CANCELLED,
    ]);
    expect(caller.ended()).toBe(true);
    expect((await cashier.approve(card)).outcome).toBe('rejected');
    expect(cashier.bill().totalPaise).toBe(114_000);
    expectUntouched(bystander, a);
  });
});

describe('[T11] nothing claims payment', () => {
  it('[T11] the check that every test here ends with fails on a line that names payment, and on the warning of the welcome said later', async () => {
    const { world } = await openShop();
    const calls = world.callers().map((caller) => caller.lines());
    expectNoPaymentNamed(calls);
    for (const line of ['Your bill is paid.', 'Payment verified.', PAYMENT_WARNING]) {
      expect(() => {
        expectNoPaymentNamed(calls.map((lines) => [...lines, line]));
      }, line).toThrow(/lines that name payment/);
    }
  });
});
