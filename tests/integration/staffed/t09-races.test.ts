import type { RequestCard } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  APPROVED_WAITING,
  DISCUSS_LINE,
  ITEMS,
  NOTHING_HERE,
  ONE_COFFEE,
  ONE_FILTER_COFFEE,
  ON_SCREEN,
  TOTAL_A,
  TWO_PACKETS_SHOWN,
  askAndSend,
  billNowShows,
  closedAsStale,
  confirmedSince,
  expectNothingCrossed,
  expectOutcomeOnce,
  expectUntouched,
  markLane,
  openTwoLanes,
  withdrawOffer,
  withdrawn,
  type LaneMark,
  type Party,
  type World,
} from './helpers/index.js';

/*
 * Two things at once (docs/TEST_PLAN.md, T09; docs/EDGE_CASES.md, EC-RACE): double clicks, actions
 * sent again, an approval against a withdrawal or a scan, and both lanes approving together (T08).
 * Each test is a whole call on lane A, with another call linked to lane B. Where two actions race,
 * both wait in the lane's queue behind a slow scan, sent in a known order while the clock stands
 * still. Where a title says that one comes after the other, the first is done before the second is
 * sent.
 */

const STALE_VERSION = { outcome: 'rejected', reason: 'staleVersion' } as const;

interface OpenCard {
  readonly world: World;
  readonly a: Party;
  readonly card: RequestCard;
  /** Writes of lane A's register before the race. */
  readonly writes: number;
  readonly other: LaneMark;
}

/** Two linked lanes, and the request for one coffee an open card on lane A, every line heard. */
async function openWithCard(): Promise<OpenCard> {
  const { world, a, b } = await openTwoLanes();
  const other = markLane(world, b);
  await askAndSend(world, a, ONE_COFFEE);
  await a.caller.hearOut();
  expect(a.caller.heard()).toEqual([]);
  const card = a.cashier.card();
  expect(card.status).toBe('DELIVERED');
  return { world, a, card, writes: a.cashier.writes().length, other };
}

/** Coffee was changed once, to one, and the request closed by its own approval. */
function expectChangedOnce({ a, card, writes }: OpenCard): void {
  const { cashier } = a;
  expect(cashier.card()).toMatchObject({
    requestId: card.requestId,
    status: 'VERIFIED',
    origin: 'COMMAND',
  });
  expect(cashier.quantityOf(ITEMS.coffee), 'one, not zero').toBe(1);
  expect(cashier.writes().length - writes, 'changes of the bill').toBe(1);
}

describe('[T09] one approval, sent more than once', () => {
  it('[T09] a double click on Change to 1: the first is taken and the second refused, with one change of the bill and one spoken outcome [EC-RACE-08]', async () => {
    const open = await openWithCard();
    const { world, a, card, other } = open;
    const click = a.cashier.commands.applyRequest(card);
    const first = a.cashier.post(click);
    const second = a.cashier.post(click);
    expect(first.actionId).not.toBe(second.actionId);
    expect(await first.done()).toEqual(APPLIED);
    expect(await second.done()).toEqual(STALE_VERSION);
    await world.settle();
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expectChangedOnce(open);
    expectUntouched(other, a);
  });

  it('[T09] the same action sent again while the register is slow, after a reconnect, and once more when the change is made: one change of the bill and one spoken outcome [EC-RACE-09]', async () => {
    const open = await openWithCard();
    const { world, a, card, writes, other } = open;
    world.setCommitFault(a.cashier, { kind: 'delay', delayMs: 1_500 });
    const click = a.cashier.commands.applyRequest(card);
    const first = a.cashier.post(click);
    const { actionId } = first;
    const again = a.cashier.post(click, { actionId });
    expect([await first.done(), await again.done()]).toEqual([APPLIED, APPLIED]);

    await a.cashier.disconnect();
    await a.cashier.connect();
    expect(a.cashier.card()).toMatchObject({
      requestId: card.requestId,
      status: 'APPROVED_PENDING',
    });
    expect(await a.cashier.post(click, { actionId }).done()).toEqual(APPLIED);
    expect(a.cashier.writes().length - writes, 'nothing written yet').toBe(0);

    await world.pass(1_500);
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(await a.cashier.post(click, { actionId }).done()).toEqual(APPLIED);
    await world.settle();
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    await world.pass(10_000);
    expect(a.caller.heard()).toEqual([]);
    expectChangedOnce(open);
    expectUntouched(other, a);
  });

  it('[T09] a click on the card as it was before Check with shopper is refused and changes nothing; on the card as it is now it works [EC-RACE-12]', async () => {
    const open = await openWithCard();
    const { world, a, card, writes, other } = open;
    expect(await a.cashier.discuss(card)).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([DISCUSS_LINE]);
    await a.caller.hearOut();
    const now = a.cashier.card();
    expect(now).toMatchObject({ requestId: card.requestId, status: 'DISCUSS' });
    expect(now.requestVersion).toBeGreaterThan(card.requestVersion);

    expect(await a.cashier.approve(card)).toEqual(STALE_VERSION);
    expect(await a.cashier.decline(card)).toEqual(STALE_VERSION);
    expect(a.cashier.card()).toEqual(now);
    expect(a.cashier.writes().length - writes).toBe(0);
    expect(a.cashier.bill().totalPaise).toBe(TOTAL_A);
    expect(a.caller.heard()).toEqual([]);

    expect(await a.cashier.approve(now)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expectChangedOnce(open);
    expectUntouched(other, a);
  });
});

/**
 * A scan of tea that the register takes a second to make: everything sent meanwhile waits behind it
 * in the lane's one queue, in the order it came. Gives the function that lets it through.
 */
async function holdQueue({ world, a }: OpenCard): Promise<() => Promise<void>> {
  world.setCommitFault(a.cashier, { kind: 'delay', delayMs: 1_000 });
  const tea = a.cashier.post(a.cashier.commands.scan(ITEMS.tea));
  await world.settle();
  world.clearFaults(a.cashier);
  return async () => {
    expect(tea.result(), 'the queue was held until now').toBeNull();
    await world.pass(1_000);
    expect(tea.result()).toEqual(APPLIED);
  };
}

describe('[T09] the caller withdraws and the cashier approves', () => {
  /** 6, the status and the offer to withdraw, heard to its end: the next 1 is a fresh 1. */
  async function hearOffer({ a }: OpenCard): Promise<void> {
    expect(await a.caller.press('6')).toEqual([ON_SCREEN, withdrawOffer('instant coffee')]);
    await a.caller.hearReadbackOut();
    expect(a.caller.heard()).toEqual([]);
  }

  /* As built: no section words how an offer ends that an approval has overtaken. */
  const NOT_WITHDRAWN = 'The status of your request changed, so it was not withdrawn.';

  it('[T09] a 1 after the approval: the caller has been told of the change and that the offer has ended, and the 1 withdraws nothing [EC-RACE-11]', async () => {
    const open = await openWithCard();
    const { world, a, card, other } = open;
    await hearOffer(open);
    expect(await a.cashier.approve(card)).toEqual(APPLIED);
    await world.pass(world.config.timing.coalesceMs);
    expect(a.caller.heard(), 'of the approval').toEqual([
      billNowShows('one packet', 90_000),
      // Said by the call itself, so it names no key.
      `${NOT_WITHDRAWN} Nothing was sent. You can ask for its status.`,
    ]);
    expect(await a.caller.press('1'), 'of the 1').toEqual([NOTHING_HERE]);
    await a.caller.hearEverythingOut();
    expect(a.caller.heard()).toEqual([]);
    expectChangedOnce(open);
    expectUntouched(other, a);
  });

  it('[T09] an approval after the 1: the request is withdrawn, the approval is refused and the bill is as it was [EC-RACE-11]', async () => {
    const open = await openWithCard();
    const { world, a, card, writes, other } = open;
    await hearOffer(open);
    expect(await a.caller.press('1')).toEqual([withdrawn('instant coffee', TWO_PACKETS_SHOWN)]);
    expect(await a.cashier.approve(card)).toEqual(STALE_VERSION);
    await a.caller.hearOut();
    await world.pass(10_000);
    expect(a.caller.heard()).toEqual([]);
    expect(a.cashier.card()).toMatchObject({ requestId: card.requestId, status: 'WITHDRAWN' });
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(2);
    expect(a.cashier.bill().totalPaise).toBe(TOTAL_A);
    expect(a.cashier.writes().length - writes).toBe(0);
    expectUntouched(other, a);
  });

  it('[T09] both in the same instant, waiting behind a slow scan, the approval in front: it alone takes effect [EC-RACE-11]', async () => {
    const open = await openWithCard();
    const { world, a, card, writes, other } = open;
    await hearOffer(open);
    const letThrough = await holdQueue(open);
    const approval = a.cashier.post(a.cashier.commands.applyRequest(card));
    await a.cashier.sync();
    expect(await a.caller.press('1')).toEqual([]);
    expect(approval.result()).toBeNull();
    expect(a.cashier.card(), 'neither has happened yet').toEqual(card);

    await letThrough();
    expect(approval.result()).toEqual(APPLIED);
    await world.pass(world.config.timing.coalesceMs);
    await a.caller.hearEverythingOut();
    expect(a.caller.heard()).toEqual([
      billNowShows('one packet', 106_000),
      `${NOT_WITHDRAWN} Press 6 for its status.`,
    ]);
    expect(a.cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(a.cashier.writes().length - writes, 'the tea and the change').toBe(2);
    expectUntouched(other, a);
  });

  it('[T09] both in the same instant, waiting behind a slow scan, the withdrawal in front: it alone takes effect [EC-RACE-11]', async () => {
    const open = await openWithCard();
    const { world, a, card, writes, other } = open;
    await hearOffer(open);
    const letThrough = await holdQueue(open);
    expect(await a.caller.press('1')).toEqual([]);
    const approval = a.cashier.post(a.cashier.commands.applyRequest(card));
    await world.settle();
    expect(approval.result()).toBeNull();
    expect(a.cashier.card(), 'neither has happened yet').toEqual(card);

    await letThrough();
    expect(approval.result()).toEqual(STALE_VERSION);
    expect(a.caller.heard()).toEqual([withdrawn('instant coffee', TWO_PACKETS_SHOWN)]);
    await a.caller.hearOut();
    await world.pass(10_000);
    expect(a.caller.heard()).toEqual([]);
    expect(a.cashier.card().status).toBe('WITHDRAWN');
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(2);
    expect(a.cashier.bill().totalPaise).toBe(130_000);
    expect(a.cashier.writes().length - writes, 'the tea alone').toBe(1);
    expectUntouched(other, a);
  });
});

describe('[T09] the same coffee is scanned and the card approved', () => {
  it('[T09] sent together, the scan runs first: the approval is refused, the request closes because the item changed, and coffee is three [EC-RACE-18]', async () => {
    const open = await openWithCard();
    const { world, a, card, writes, other } = open;
    const letThrough = await holdQueue(open);
    const scan = a.cashier.post(a.cashier.commands.scan(ITEMS.coffee));
    const approval = a.cashier.post(a.cashier.commands.applyRequest(card));
    await letThrough();
    expect([scan.result(), approval.result()]).toEqual([APPLIED, STALE_VERSION]);
    await expectOutcomeOnce(world, a, closedAsStale('instant coffee'));
    expect(a.cashier.card()).toMatchObject({ requestId: card.requestId, status: 'STALE' });
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(3);
    expect(a.cashier.writes().length - writes, 'the tea and the coffee scanned').toBe(2);
    expectUntouched(other, a);
  });

  it('[T09] sent together, the scan gets between the approval and its write: the write finds the line changed and changes nothing, and the request closes because the item changed [EC-RACE-18]', async () => {
    const open = await openWithCard();
    const { world, a, card, writes, other } = open;
    const letThrough = await holdQueue(open);
    const approval = a.cashier.post(a.cashier.commands.applyRequest(card));
    const scan = a.cashier.post(a.cashier.commands.scan(ITEMS.coffee));
    await letThrough();
    expect([approval.result(), scan.result()]).toEqual([APPLIED, APPLIED]);
    await expectOutcomeOnce(world, a, closedAsStale('instant coffee'));
    expect(a.cashier.card()).toMatchObject({ requestId: card.requestId, status: 'STALE' });
    expect(a.cashier.quantityOf(ITEMS.coffee), 'three, not one').toBe(3);
    expect(a.cashier.writes().length - writes, 'the tea and the coffee scanned').toBe(2);
    expectUntouched(other, a);
  });

  it('[T09] a scan after the approved change, before the caller is told of it: the scan adds a packet to the one that is left, and the caller is told what the bill shows then [EC-RACE-18]', async () => {
    const open = await openWithCard();
    const { world, a, card, writes, other } = open;
    const instant = world.scheduler.now();
    expect(await a.cashier.approve(card)).toEqual(APPLIED);
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(await a.cashier.scan(ITEMS.coffee)).toEqual(APPLIED);
    expect(world.scheduler.now()).toBe(instant);
    expect(a.cashier.card()).toMatchObject({ requestId: card.requestId, status: 'VERIFIED' });
    await expectOutcomeOnce(world, a, confirmedSince(TWO_PACKETS_SHOWN, TOTAL_A));
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(2);
    expect(a.cashier.writes().length - writes, 'the change and the scan').toBe(2);
    expectUntouched(other, a);
  });
});

describe('[T08] both lanes approve at the same time', () => {
  it('[T08] lane A with a slow register and lane B with a quick one: each call hears its own outcome and nothing of the other [EC-APPR-01, EC-APPR-02]', async () => {
    const { world, a, b } = await openTwoLanes();
    const cardA = await askAndSend(world, a, ONE_COFFEE);
    await a.caller.hearOut();
    const cardB = await askAndSend(world, b, ONE_FILTER_COFFEE);
    await b.caller.hearOut();
    const writes = { a: a.cashier.writes().length, b: b.cashier.writes().length };
    world.setCommitFault(a.cashier, { kind: 'delay', delayMs: 7_000 });

    const approvals = [
      a.cashier.post(a.cashier.commands.applyRequest(cardA)),
      b.cashier.post(b.cashier.commands.applyRequest(cardB)),
    ];
    await world.settle();
    expect(approvals.map((approval) => approval.result())).toEqual([APPLIED, APPLIED]);
    expect(a.cashier.card().status).toBe('APPROVED_PENDING');
    expect(b.cashier.card().status).toBe('VERIFIED');

    await world.pass(world.config.timing.coalesceMs);
    expect(b.caller.heard()).toEqual([billNowShows('one packet', 26_000)]);
    expect(a.caller.heard()).toEqual([]);
    const done = markLane(world, b);
    await world.pass(2_000 - world.config.timing.coalesceMs);
    expect(a.caller.heard()).toEqual([APPROVED_WAITING]);
    await a.caller.hearOut();
    expect(a.caller.heard()).toEqual([]);
    await world.pass(1_000);
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));

    expect(b.caller.relay.messages().length, 'nothing more was said on lane B').toBe(done.messages);
    expect(a.cashier.card()).toMatchObject({ requestId: cardA.requestId, status: 'VERIFIED' });
    expect(b.cashier.card()).toMatchObject({ requestId: cardB.requestId, status: 'VERIFIED' });
    expect(a.cashier.bill().totalPaise).toBe(90_000);
    expect(b.cashier.bill().totalPaise).toBe(26_000);
    expect(a.cashier.writes().length - writes.a).toBe(1);
    expect(b.cashier.writes().length - writes.b).toBe(1);
    expectNothingCrossed(world, a, b);
    expectNothingCrossed(world, b, a);
  });
});
