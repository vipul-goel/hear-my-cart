import type { RequestCard } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  DISCUSS_LINE,
  FEED_LOST,
  ONE_COFFEE,
  ON_SCREEN,
  RECEIPT_OUTSTANDING,
  SENDING,
  TWO_PACKETS_SHOWN,
  askAndSend,
  askFor,
  expectUntouched,
  expired,
  markLane,
  openTwoLanes,
  withdrawOffer,
  withdrawn,
  type Cashier,
  type Party,
  type World,
} from './helpers/index.js';

/*
 * Delivery and receipts with two calls on two lanes, over the real register socket
 * (docs/TEST_PLAN.md, T07; docs/FEATURES.md, F06 and sections 7.4 to 7.6; docs/EDGE_CASES.md,
 * EC-DELIV). The caller may hear that the request is on the screen only once the register has said
 * that it rendered that card.
 */

/** A request without a receipt is spoken of this long after it was sent (section 7.5). */
const RECEIPT_NOTICE_MS = 5_000;
/** A request nobody approved expires this long after it was sent (section 7.5). */
const REQUEST_LIFE_MS = 120_000;

/** The answer to a step that has been taken already, or whose request is closed: nothing changed. */
const NO_STEP = { outcome: 'rejected', reason: 'alreadyApplied' };

/** The answer to a decision on a request that has changed since: nothing changed. */
const OUT_OF_DATE = { outcome: 'rejected', reason: 'staleVersion' };

/** 2 at the offer to withdraw. As built. */
const REQUEST_KEPT = 'Nothing was sent. Your request was not withdrawn and is still open.';

/** Two minutes passed while the bill cannot be read to the caller: no item is named. As built. */
const EXPIRED_BILL_UNAVAILABLE =
  'Your request expired before the cashier acted on it. You can make a new request.';

/** How often the call has said a line so far. */
function timesSaid({ caller }: Party, line: string): number {
  return caller.lines().filter((said) => said === line).length;
}

/** The one open request of the lane, as the request service holds it. */
function openCard(world: World, cashier: Cashier): RequestCard {
  const open = world.services.requests.openCards(cashier.lane);
  expect(open).toHaveLength(1);
  const [card] = open;
  if (card === undefined) throw new Error('The lane has no open request.');
  return card;
}

describe('[T07] a receipt that is late', () => {
  it('[T07] without a receipt the caller hears only that the request is being sent, at exactly 5 seconds that the screen has not confirmed it, and that it is on the screen only once the receipt has come (EC-DELIV-03, -04)', async () => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);
    const { caller, cashier } = a;
    cashier.receipts = 'manual';

    const card = await askAndSend(world, a, ONE_COFFEE);
    expect(card.status).toBe('QUEUED');
    await world.pass(RECEIPT_NOTICE_MS - 1);
    expect(caller.heard()).toEqual([]);
    await world.pass(1);
    expect(caller.heard()).toEqual([RECEIPT_OUTSTANDING]);
    await world.pass(3_000);
    expect(caller.heard()).toEqual([]);
    expect(cashier.card()).toEqual(card);

    expect(await cashier.rendered(card)).toEqual(APPLIED);
    expect(caller.heard()).toEqual([ON_SCREEN]);
    expect(cashier.card()).toMatchObject({ requestId: card.requestId, status: 'DELIVERED' });
    await caller.hearOut();
    await world.pass(2 * RECEIPT_NOTICE_MS);
    expect(caller.heard()).toEqual([]);
    expectUntouched(bystander, a);
  });

  it('[T07] a receipt the server holds back for 8 seconds counts when it is processed, and a caller who asks for the status meanwhile is not told that the request is on the screen (EC-DELIV-03, -04)', async () => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);
    const { caller, cashier } = a;
    world.setReceiptFault(cashier, { kind: 'delay', delayMs: 8_000 });

    const card = await askAndSend(world, a, ONE_COFFEE);
    expect(card.status).toBe('QUEUED');
    expect(await caller.press('6')).toEqual([SENDING, withdrawOffer('instant coffee')]);
    expect(await caller.press('2')).toEqual([REQUEST_KEPT]);
    await world.pass(RECEIPT_NOTICE_MS);
    expect(caller.heard()).toEqual([RECEIPT_OUTSTANDING]);
    await world.pass(2_999);
    expect(caller.heard()).toEqual([]);
    expect(cashier.card().status).toBe('QUEUED');
    await world.pass(1);
    expect(caller.heard()).toEqual([ON_SCREEN]);
    expect(cashier.card().status).toBe('DELIVERED');
    expect(cashier.cardFrames(card.requestId)).toEqual({ cards: 1, updates: 1 });
    expectUntouched(bystander, a);
  });

  it('[T07] a receipt that comes after the caller withdrew the request changes nothing, and nothing is said of it (EC-RACE-13)', async () => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);
    const { caller, cashier } = a;
    cashier.receipts = 'manual';
    const card = await askAndSend(world, a, ONE_COFFEE);

    expect(await caller.press('6')).toEqual([SENDING, withdrawOffer('instant coffee')]);
    await caller.hearReadbackOut();
    expect(caller.heard()).toEqual([RECEIPT_OUTSTANDING]);
    expect(await caller.press('1')).toEqual([withdrawn('instant coffee', TWO_PACKETS_SHOWN)]);
    const closed = cashier.card();
    expect(closed).toMatchObject({ requestId: card.requestId, status: 'WITHDRAWN' });

    for (const shown of [card, closed]) {
      expect(await cashier.rendered(shown)).toEqual(NO_STEP);
    }
    await caller.hearOut();
    await world.pass(RECEIPT_NOTICE_MS);
    expect(caller.heard()).toEqual([]);
    expect(cashier.card()).toEqual(closed);
    expect(timesSaid(a, ON_SCREEN)).toBe(0);
    expectUntouched(bystander, a);
  });

  it('[T07] a receipt that was on its way when the request expired changes nothing, and nothing is said of it (EC-RACE-13)', async () => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);
    const { caller, cashier } = a;
    cashier.receipts = 'manual';
    world.setReceiptFault(cashier, { kind: 'delay', delayMs: REQUEST_LIFE_MS + 1_000 });
    const card = await askAndSend(world, a, ONE_COFFEE);
    const receipt = cashier.post(cashier.commands.cardRendered(card));

    await world.pass(RECEIPT_NOTICE_MS);
    expect(caller.heard()).toEqual([RECEIPT_OUTSTANDING]);
    await world.pass(REQUEST_LIFE_MS - RECEIPT_NOTICE_MS);
    expect(caller.heard()).toEqual([expired('instant coffee')]);
    const closed = cashier.card();
    expect(closed).toMatchObject({ requestId: card.requestId, status: 'EXPIRED', actions: [] });

    expect(receipt.result(), 'the receipt is still on its way').toBeNull();
    await world.pass(1_000);
    expect(await receipt.done()).toEqual(NO_STEP);
    await caller.hearOut();
    await world.pass(RECEIPT_NOTICE_MS);
    expect(caller.heard()).toEqual([]);
    expect(cashier.card()).toEqual(closed);
    expect(timesSaid(a, ON_SCREEN)).toBe(0);
    expectUntouched(bystander, a);
  });

  it('[T07] with no browser connected from before the 1, the request stays unconfirmed and expires at exactly 120 seconds, the caller hears why, and the register that comes back has no card and cannot act on the request (EC-DELIV-11)', async () => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);
    const { caller, cashier } = a;
    await askFor(world, a, ONE_COFFEE);
    await caller.hearReadbackOut();
    await cashier.disconnect();
    expect(await caller.press('1')).toEqual([SENDING]);
    const unseen = openCard(world, cashier);

    await world.pass(RECEIPT_NOTICE_MS);
    expect(caller.heard()).toEqual([RECEIPT_OUTSTANDING]);
    await world.pass(REQUEST_LIFE_MS - RECEIPT_NOTICE_MS - 1);
    expect(caller.heard()).toEqual([FEED_LOST]);
    expect(openCard(world, cashier)).toEqual(unseen);
    expect(unseen.status).toBe('QUEUED');
    await world.pass(1);
    expect(caller.heard()).toEqual([EXPIRED_BILL_UNAVAILABLE]);
    expect(world.services.requests.openCards(cashier.lane)).toEqual([]);

    // Only open cards are sent to a register that comes back (section 7.1).
    await cashier.connect();
    expect(cashier.cards()).toEqual([]);
    expect(await cashier.rendered(unseen)).toEqual(NO_STEP);
    expect(await cashier.approve(unseen)).toEqual(OUT_OF_DATE);
    await caller.hearOut();
    await world.pass(RECEIPT_NOTICE_MS);
    expect(caller.heard()).toEqual([]);
    expect(cashier.cardFrames(unseen.requestId)).toEqual({ cards: 0, updates: 0 });
    expect(cashier.writes(), 'the sample bill and nothing after it').toHaveLength(1);
    expect(timesSaid(a, ON_SCREEN)).toBe(0);
    expectUntouched(bystander, a);
  });
});

describe('[T07] one card, however often it is sent and rendered', () => {
  it('[T07] a request sent while the browser is disconnected is one card under its one ID after the reconnect; rendered twice, resent, from a second tab and after a reload it is one transition and one line (EC-DELIV-05, -06, -07)', async () => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);
    const { caller, cashier } = a;
    cashier.receipts = 'manual';

    await askFor(world, a, ONE_COFFEE);
    await caller.hearReadbackOut();
    await cashier.disconnect();
    expect(await caller.press('1')).toEqual([SENDING]);
    expect(cashier.framesOf('Card')).toEqual([]);
    const { requestId } = openCard(world, cashier);
    await world.pass(20_000);
    expect(caller.heard()).toEqual([RECEIPT_OUTSTANDING, FEED_LOST]);

    await cashier.connect();
    expect(caller.heard()).toEqual([]);
    const card = cashier.card();
    expect(card).toMatchObject({ requestId, status: 'QUEUED' });
    expect(cashier.cards()).toHaveLength(1);
    expect(cashier.cardFrames(requestId)).toEqual({ cards: 1, updates: 0 });

    const receipt = cashier.post(cashier.commands.cardRendered(card));
    expect(await receipt.done()).toEqual(APPLIED);
    await world.settle();
    expect(caller.heard()).toEqual([ON_SCREEN]);
    const delivered = cashier.card();
    expect(delivered).toMatchObject({ requestId, status: 'DELIVERED' });

    // The same receipt once more, a second one, one from another tab, and one after a reload.
    const resent = cashier.post(receipt.command, { actionId: receipt.actionId });
    expect(await resent.done(), 'the first answer again').toEqual(APPLIED);
    expect(await cashier.rendered(card)).toEqual(NO_STEP);
    expect(await cashier.rendered(delivered)).toEqual(NO_STEP);
    const tab = await cashier.openTab();
    tab.receipts = 'manual';
    expect(tab.cards()).toEqual([delivered]);
    expect(await tab.rendered()).toEqual(NO_STEP);
    expect(cashier.cardFrames(requestId), 'one transition').toEqual({ cards: 1, updates: 1 });
    await cashier.disconnect();
    await cashier.connect();
    expect(cashier.cards()).toEqual([delivered]);
    expect(await cashier.rendered()).toEqual(NO_STEP);

    await caller.hearEverythingOut();
    await world.pass(2 * RECEIPT_NOTICE_MS);
    expect(caller.heard()).toEqual([]);
    expect(timesSaid(a, ON_SCREEN)).toBe(1);
    expect(openCard(world, cashier)).toEqual(delivered);
    expectUntouched(bystander, a);
  });
});

describe('[T07] Check with shopper', () => {
  it('[T07] Check with shopper is heard once and leaves the request open, the bill as it was and the card with its actions; a second one adds nothing, and nothing was approved (EC-APPR-09)', async () => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);
    const { caller, cashier } = a;
    const card = await askAndSend(world, a, ONE_COFFEE);
    await caller.hearOut();
    const bill = cashier.bill();
    const writes = cashier.writes();

    expect(await cashier.discuss(card)).toEqual(APPLIED);
    expect(caller.heard()).toEqual([DISCUSS_LINE]);
    const discussed = cashier.card();
    expect(discussed).toMatchObject({
      requestId: card.requestId,
      status: 'DISCUSS',
      actions: card.actions,
    });
    expect([...card.actions].sort()).toEqual(['ApplyRequest', 'Decline', 'Discuss']);

    expect(await cashier.discuss(discussed)).toEqual(NO_STEP);
    await caller.hearOut();
    // Longer than an approval could stay without a word (section 7.5: 2 and 10 seconds).
    await world.pass(15_000);
    expect(caller.heard()).toEqual([]);
    expect(cashier.card()).toEqual(discussed);
    expect(openCard(world, cashier)).toEqual(discussed);
    expect(cashier.cardFrames(card.requestId)).toEqual({ cards: 1, updates: 2 });
    expect(cashier.bill()).toEqual(bill);
    expect(cashier.writes()).toEqual(writes);
    expectUntouched(bystander, a);
  });
});
