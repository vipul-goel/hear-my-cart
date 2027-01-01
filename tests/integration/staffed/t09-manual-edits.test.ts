import type { RequestCard } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { lineChange } from '../../../apps/server/src/services/requests/test-support.js';
import {
  ALREADY_ONE,
  APPLIED,
  APPROVED_WAITING,
  ITEMS,
  NO_BREAD,
  ONE_COFFEE,
  ON_SCREEN,
  TOTAL_A,
  alreadyRemoved,
  askAndSend,
  billNowShows,
  closedAsStale,
  expectOutcomeOnce,
  expectUntouched,
  markLane,
  openTwoLanes,
  removedFromBill,
  totalLine,
  withdrawOffer,
  type LaneMark,
  type Party,
  type SpokenRequest,
  type World,
} from './helpers/index.js';

/*
 * The register changes by hand while a request is open (docs/TEST_PLAN.md, T09;
 * docs/EDGE_CASES.md, EC-RACE): to the quantity asked for, to another one, by a scan, by removing
 * the item and scanning it again, and on a line the request is not about. Each test is a whole call
 * on lane A, with another call linked to lane B.
 */

const STALE_COFFEE = closedAsStale('instant coffee');
/** 2 after the offer to withdraw. As built: no section words it. */
const REQUEST_KEPT = 'Your request was not withdrawn and is still open.';

/** The same request once three packets are on the bill: the readback names what is there now. */
const ONE_COFFEE_OF_THREE: SpokenRequest = {
  ...ONE_COFFEE,
  readback:
    'Instant coffee, 200 g packet. Ask the cashier to change three packets to one? Please say yes to send it, or no to cancel it.',
};

interface OpenCard {
  readonly world: World;
  readonly a: Party;
  /** The card as the screen showed it before the register changed. */
  readonly card: RequestCard;
  /** Writes of lane A's register before the change. */
  readonly writes: number;
  readonly other: LaneMark;
}

/** Two linked lanes, and the request an open card on lane A with every line heard out. */
async function openWithCard(request: SpokenRequest): Promise<OpenCard> {
  const { world, a, b } = await openTwoLanes();
  const other = markLane(world, b);
  await askAndSend(world, a, request);
  await a.caller.hearOut();
  expect(a.caller.heard()).toEqual([]);
  const card = a.cashier.card();
  expect(card).toMatchObject({ status: 'DELIVERED' });
  expect(card.actions).toContain('ApplyRequest');
  return { world, a, card, writes: a.cashier.writes().length, other };
}

/** Every control the old card had is refused, and neither the bill nor the call notices. */
async function expectOldCardDead({ world, a, card }: OpenCard): Promise<void> {
  const { cashier, caller } = a;
  const now = cashier.cards().find(({ requestId }) => requestId === card.requestId);
  expect(now?.actions, 'controls on the closed card').toEqual([]);
  const { revision } = cashier.bill();
  const writes = cashier.writes().length;
  const { applyRequest, discuss, decline } = cashier.commands;
  for (const command of [applyRequest, discuss, decline]) {
    expect((await cashier.act(command(card))).outcome).toBe('rejected');
    expect((await cashier.act(command(now))).outcome).toBe('rejected');
  }
  expect(cashier.cards().find(({ requestId }) => requestId === card.requestId)).toEqual(now);
  await world.pass(world.config.timing.coalesceMs);
  expect(cashier.bill().revision).toBe(revision);
  expect(cashier.writes().length).toBe(writes);
  expect(caller.heard()).toEqual([]);
}

describe('[T09] the cashier makes the change by hand', () => {
  it('[T09] coffee set to one before the approval closes the request as done by hand: the caller hears "Your bill already shows one.", the card is dead and the quantity is not touched again [EC-RACE-01]', async () => {
    const open = await openWithCard(ONE_COFFEE);
    const { world, a, card, writes, other } = open;

    expect(await a.cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    expect(a.cashier.card()).toMatchObject({
      requestId: card.requestId,
      status: 'VERIFIED',
      origin: 'MANUAL',
    });
    await expectOutcomeOnce(world, a, ALREADY_ONE);
    await expectOldCardDead(open);

    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(a.cashier.writes().length - writes, 'the write by hand alone').toBe(1);
    expect(await a.caller.press('3')).toEqual([totalLine(90_000)]);
    expectUntouched(other, a);
  });

  /**
   * A slow register with three things waiting in turn: a scan of tea, the approval, and a change of
   * the coffee by hand. The approval is taken after the first, so its own write comes last.
   */
  async function changeWhileApproved(open: OpenCard, byHand: number): Promise<void> {
    const { world, a, card, writes } = open;
    const { cashier, caller } = a;
    world.setCommitFault(cashier, { kind: 'delay', delayMs: 1_500 });
    const tea = cashier.post(cashier.commands.scan(ITEMS.tea));
    const approval = cashier.post(cashier.commands.applyRequest(card));
    const change = cashier.post(cashier.commands.setQuantity(ITEMS.coffee, byHand));
    await world.pass(1_500);
    expect([tea.result(), approval.result(), change.result()]).toEqual([APPLIED, APPLIED, null]);
    expect(cashier.card().status).toBe('APPROVED_PENDING');
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(2);

    await world.pass(1_500);
    expect(change.result()).toEqual(APPLIED);
    expect(cashier.quantityOf(ITEMS.coffee), 'by hand, while the approval waits').toBe(byHand);
    expect(cashier.card().status).toBe('APPROVED_PENDING');
    expect(caller.heard()).toEqual([]);
    await world.pass(500);
    expect(caller.heard()).toEqual([APPROVED_WAITING]);
    await world.pass(1_000);
    expect(cashier.quantityOf(ITEMS.coffee), 'the approved write changed nothing').toBe(byHand);
    expect(cashier.writes().length - writes, 'the tea and the change by hand').toBe(2);
  }

  it('[T09] coffee set to one by hand while the approved change still waits: the approved change does nothing, the request closes as done by hand, and coffee stays at one [EC-RACE-19]', async () => {
    const open = await openWithCard(ONE_COFFEE);
    const { world, a, other } = open;
    await changeWhileApproved(open, 1);
    expect(a.cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'MANUAL' });
    world.clearFaults(a.cashier);
    await world.pass(world.config.timing.coalesceMs);
    await a.caller.hearEverythingOut();
    expect(a.caller.heard()).toEqual([ALREADY_ONE]);
    await expectOldCardDead(open);
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(a.cashier.bill().totalPaise).toBe(106_000);
    expectUntouched(other, a);
  });

  it('[T09] coffee set to three by hand while the approved change still waits: the approved change does nothing and the request closes, because the item changed [EC-RACE-19]', async () => {
    const open = await openWithCard(ONE_COFFEE);
    const { world, a, other } = open;
    await changeWhileApproved(open, 3);
    expect(a.cashier.card()).toMatchObject({ status: 'STALE', origin: null });
    world.clearFaults(a.cashier);
    await world.pass(world.config.timing.coalesceMs);
    await a.caller.hearEverythingOut();
    expect(a.caller.heard()).toEqual([STALE_COFFEE]);
    await expectOldCardDead(open);
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(3);
    expect(a.cashier.bill().totalPaise).toBe(154_000);
    expectUntouched(other, a);
  });
});

describe('[T09] the coffee becomes three while the request for one is open', () => {
  it.each([
    {
      how: 'by hand',
      id: 'EC-RACE-02',
      change: ({ cashier }: Party) => cashier.setQuantity(ITEMS.coffee, 3),
    },
    {
      how: 'by a scan of another packet',
      id: 'EC-RACE-03',
      change: ({ cashier }: Party) => cashier.scan(ITEMS.coffee),
    },
  ])(
    '[T09] $how: the request closes, Change to 1 is refused, the caller hears why and is offered a new request, and that one is read back with three and works [$id]',
    async ({ change }) => {
      const open = await openWithCard(ONE_COFFEE);
      const { world, a, card, writes, other } = open;

      expect(await change(a)).toEqual(APPLIED);
      expect(a.cashier.card()).toMatchObject({ requestId: card.requestId, status: 'STALE' });
      expect((await a.cashier.approve(card)).outcome, 'the click').toBe('rejected');
      await expectOutcomeOnce(world, a, STALE_COFFEE);
      await expectOldCardDead(open);
      expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(3);
      expect(a.cashier.writes().length - writes).toBe(1);

      const fresh = await askAndSend(world, a, ONE_COFFEE_OF_THREE);
      expect(fresh.requestId).not.toBe(card.requestId);
      expect(fresh).toMatchObject({ existingQuantity: 3, requestedQuantity: 1 });
      await a.caller.hearOut();
      expect(await a.cashier.approve(fresh)).toEqual(APPLIED);
      await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
      expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
      expect(a.cashier.writes().length - writes).toBe(2);
      expectUntouched(other, a);
    },
  );
});

describe('[T09] the item is removed and scanned again', () => {
  it('[T09] coffee: the request closes, and the old card does not touch the new line, which has an identity of its own [EC-RACE-04]', async () => {
    const open = await openWithCard(ONE_COFFEE);
    const { world, a, card, writes, other } = open;
    const oldLine = a.cashier.line(ITEMS.coffee).lineId;

    expect(await a.cashier.setQuantity(ITEMS.coffee, 0)).toEqual(APPLIED);
    expect(await a.cashier.scan(ITEMS.coffee)).toEqual(APPLIED);
    const line = a.cashier.line(ITEMS.coffee);
    expect(line.lineId).not.toBe(oldLine);
    expect(line.quantity).toBe(1);
    expect(a.cashier.card()).toMatchObject({ requestId: card.requestId, status: 'STALE' });
    await expectOutcomeOnce(world, a, STALE_COFFEE);

    await expectOldCardDead(open);
    expect(a.cashier.line(ITEMS.coffee), 'the new line').toEqual(line);
    expect(a.cashier.bill().totalPaise).toBe(90_000);
    expect(a.cashier.writes().length - writes, 'the two changes by hand').toBe(2);
    expectUntouched(other, a);
  });

  it('[T09] bread removed by hand and scanned again: the removal request is done, the old card never removes the new bread, 6 says that it was added again, and a new request removes it [EC-RACE-05, EC-RACE-06]', async () => {
    const open = await openWithCard(NO_BREAD);
    const { world, a, card, writes, other } = open;
    const oldLine = a.cashier.line(ITEMS.bread).lineId;

    expect(await a.cashier.setQuantity(ITEMS.bread, 0)).toEqual(APPLIED);
    expect(a.cashier.card()).toMatchObject({
      requestId: card.requestId,
      status: 'VERIFIED',
      origin: 'MANUAL',
    });
    await expectOutcomeOnce(world, a, alreadyRemoved('Bread'));

    expect(await a.cashier.scan(ITEMS.bread)).toEqual(APPLIED);
    const line = a.cashier.line(ITEMS.bread);
    expect(line.lineId).not.toBe(oldLine);
    await expectOldCardDead(open);
    expect(a.cashier.line(ITEMS.bread), 'the new line').toEqual(line);
    expect(a.cashier.bill().totalPaise).toBe(TOTAL_A);
    expect(a.cashier.writes().length - writes, 'the two changes by hand').toBe(2);
    expect(await a.caller.press('6')).toEqual([
      'Bread was removed and added again. One loaf is on the register.',
    ]);
    await a.caller.hearOut();

    const fresh = await askAndSend(world, a, NO_BREAD);
    expect(fresh.requestId).not.toBe(card.requestId);
    expect(lineChange(fresh).lineId).toBe(line.lineId);
    await a.caller.hearOut();
    expect(await a.cashier.approve(fresh)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, removedFromBill('Bread', 104_000));
    expect(a.cashier.quantityOf(ITEMS.bread)).toBe(0);
    expect(a.cashier.writes().length - writes).toBe(3);
    expectUntouched(other, a);
  });
});

describe('[T09] another item is scanned', () => {
  it('[T09] tea scanned while the coffee request is open leaves it valid: the approval on the card as it was still applies, and the total has the tea in it [EC-RACE-07]', async () => {
    const { world, a, card, writes, other } = await openWithCard(ONE_COFFEE);
    const { revision } = a.cashier.bill();

    expect(await a.cashier.scan(ITEMS.tea)).toEqual(APPLIED);
    expect(a.cashier.bill().revision).toBe(revision + 1);
    expect(a.cashier.card(), 'the card is as it was').toEqual(card);
    expect(await a.caller.press('6')).toEqual([ON_SCREEN, withdrawOffer('instant coffee')]);
    await a.caller.hearOut();
    expect(await a.caller.press('2')).toEqual([REQUEST_KEPT]);
    await a.caller.hearOut();

    expect(await a.cashier.approve(card)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 106_000));
    expect(a.cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(a.cashier.quantityOf(ITEMS.tea)).toBe(2);
    expect(a.cashier.writes().length - writes).toBe(2);
    expectUntouched(other, a);
  });
});
