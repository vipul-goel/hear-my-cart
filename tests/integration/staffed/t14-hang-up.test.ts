import type { RequestCard } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { createMockRelayCaller } from '../../support/mock-relay-caller/index.js';
import { LOCAL_VALUES, PUBLIC_BASE_URL } from '../voice/voice-call.js';
import {
  APPLIED,
  DISCUSS_LINE,
  ITEMS,
  LANE_RESET,
  NOTHING_HERE,
  NO_REQUEST_SENT,
  NUMBER_A,
  NUMBER_C,
  ONE_COFFEE,
  UNCERTAIN_LINE,
  APPROVED_WAITING,
  askAndSend,
  askFor,
  expectUntouched,
  isOpenCard,
  markLane,
  openTwoLanes,
  unconfirmedAtLaneEnd,
  type Caller,
  type Cashier,
  type HangUp,
  type LaneMark,
  type Party,
  type World,
} from './helpers/index.js';

/*
 * The caller hangs up (docs/TEST_PLAN.md, T14; docs/FEATURES.md, F08 and section 7.6;
 * docs/EDGE_CASES.md, EC-CALL): in every state a request can be in, by the relay socket, by the
 * platform's callbacks or by both. What was not approved ends with the call; what was approved is
 * settled on its own lane, and no call hears of it. The call of lane B is linked all the while.
 */

/* The totals of lane A's bill as the call says them, each written out by hand. */
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_900 = 'Your current total is nine hundred rupees.';

/** 4 with no change since this call was linked. As built. */
const NO_CHANGES = 'No item on the bill has changed since you connected.';

const CALL_ENDED = { status: 'EXPIRED', expiredReason: 'callEnded', actions: [] } as const;

interface Checkout {
  readonly world: World;
  readonly a: Party;
  readonly other: LaneMark;
}

/** Two linked lanes; lane B is marked, and nothing of what follows may reach it. */
async function openCheckout(): Promise<Checkout> {
  const { world, a, b } = await openTwoLanes();
  return { world, a, other: markLane(world, b) };
}

/** The caller asks for one coffee and sends it, and everything said of it has been heard out. */
async function sendCoffee(world: World, party: Party): Promise<RequestCard> {
  await askAndSend(world, party, ONE_COFFEE);
  await party.caller.hearOut();
  expect(party.caller.heard()).toEqual([]);
  return party.cashier.card();
}

/** The call has no link any more, and was sent nothing after it hung up. */
function expectGone(world: World, { cashier, caller }: Party): void {
  expect(world.services.pairing.linkOf(caller.handle), 'the pairing is gone').toBeNull();
  expect(cashier.pairing()?.status).not.toBe('linked');
  expect(caller.heard(), 'nothing is said after the call hung up').toEqual([]);
}

/**
 * The next shopper pairs with the lane and hears the bill as it is, no change from before the link,
 * no request and nothing waiting for a key; and for two minutes nothing is said by itself.
 */
async function expectNextShopperClean(
  world: World,
  cashier: Cashier,
  total: string,
  number = NUMBER_C,
): Promise<Party> {
  const next = await world.pair(cashier, await world.dial(number));
  await next.caller.hearEverythingOut();
  expect(next.caller.heard()).toEqual([]);
  for (const [key, line] of [
    ['3', total],
    ['4', NO_CHANGES],
    ['6', NO_REQUEST_SENT],
    ['1', NOTHING_HERE],
  ] as const) {
    expect(await next.caller.press(key), `the key ${key}`).toEqual([line]);
    await next.caller.hearOut();
  }
  await world.pass(120_000);
  expect(next.caller.heard(), 'nothing of the shopper before').toEqual([]);
  return next;
}

describe('[T14] the caller hangs up before the cashier has approved', () => {
  it('[T14] while the request is being read back: there is no card, the unsent request is gone, and the next shopper on the lane starts clean [EC-CALL-01]', async () => {
    const { world, a, other } = await openCheckout();
    await askFor(world, a, ONE_COFFEE);
    expect(a.caller.playing()).toEqual([ONE_COFFEE.readback]);
    await a.caller.hangUp('socket');
    expectGone(world, a);
    await expectNextShopperClean(world, a.cashier, TOTAL_1140);
    expect(a.cashier.cards()).toEqual([]);
    expectUntouched(other, a);
  });

  const unapproved: readonly {
    readonly state: 'QUEUED' | 'DELIVERED' | 'DISCUSS';
    readonly how: HangUp;
    readonly id: string;
  }[] = [
    { state: 'QUEUED', how: 'status', id: 'EC-CALL-02' },
    { state: 'DELIVERED', how: 'socketThenStatus', id: 'EC-CALL-03' },
    { state: 'DISCUSS', how: 'statusThenSocket', id: 'EC-CALL-04' },
  ];
  it.each(unapproved)(
    '[T14] with the request $state, hung up as "$how": it expires because the call ended, its card has no control left, nobody is told, and the next shopper on the lane starts clean [$id]',
    async ({ state, how }) => {
      const { world, a, other } = await openCheckout();
      const { cashier } = a;
      if (state === 'QUEUED') cashier.receipts = 'manual';
      await sendCoffee(world, a);
      if (state === 'DISCUSS') {
        expect(await cashier.discuss()).toEqual(APPLIED);
        expect(a.caller.heard()).toEqual([DISCUSS_LINE]);
      }
      const card = cashier.card();
      expect(card.status).toBe(state);
      const bill = cashier.bill();
      const writes = cashier.writes().length;

      await a.caller.hangUp(how);
      expectGone(world, a);
      expect(cashier.cards()).toHaveLength(1);
      expect(cashier.card()).toMatchObject({ requestId: card.requestId, ...CALL_ENDED });
      expect(world.services.requests.openCards(cashier.lane)).toEqual([]);

      await expectNextShopperClean(world, cashier, TOTAL_1140);
      for (const late of [card, cashier.card()]) {
        expect((await cashier.approve(late)).outcome, 'a late click').toBe('rejected');
      }
      expect(cashier.card()).toMatchObject({ requestId: card.requestId, ...CALL_ENDED });
      expect(cashier.bill()).toEqual(bill);
      expect(cashier.writes()).toHaveLength(writes);
      expectUntouched(other, a);
    },
  );
});

describe('[T14] the caller hangs up after the cashier has approved', () => {
  /** The answer to Issue new code while the request of the call that ended is not settled. */
  const STILL_SETTLING = { outcome: 'rejected', reason: 'requestSettling' };
  const approved = [
    {
      state: 'APPROVED_PENDING',
      how: 'dropped',
      settled: 'when its late result comes',
      fault: { kind: 'delay', delayMs: 6_000 },
      hangUpAfterMs: 1_000,
      settledAfterMs: 6_000,
      id: 'EC-CALL-05',
    },
    {
      state: 'APPROVED_PENDING',
      how: 'status',
      settled: 'from the bill, its result being lost',
      fault: { kind: 'appliedUnconfirmed' },
      hangUpAfterMs: 1_000,
      settledAfterMs: 10_000,
      id: 'EC-CALL-05',
    },
    {
      state: 'UNCERTAIN',
      how: 'socket',
      settled: 'when its late result comes',
      fault: { kind: 'delay', delayMs: 20_000 },
      hangUpAfterMs: 15_000,
      settledAfterMs: 20_000,
      id: 'EC-CALL-06',
    },
  ] as const;
  it.each(approved)(
    '[T14] with the request $state, hung up as "$how": it does not expire and is settled on the same lane $settled, with one write; nobody is told, and the next shopper starts clean [$id]',
    async ({ state, how, fault, hangUpAfterMs, settledAfterMs }) => {
      const { world, a, other } = await openCheckout();
      const { cashier, caller } = a;
      const { requestId } = await sendCoffee(world, a);
      const writes = cashier.writes().length;
      world.setCommitFault(cashier, fault);
      const at = world.scheduler.now();
      expect(await cashier.approve()).toEqual(APPLIED);
      world.clearFaults(cashier);
      await world.passUntil(at + hangUpAfterMs);
      expect(caller.heard()).toEqual(
        state === 'UNCERTAIN' ? [APPROVED_WAITING, UNCERTAIN_LINE] : [],
      );
      expect(cashier.card().status).toBe(state);

      await caller.hangUp(how);
      expectGone(world, a);
      expect(cashier.card()).toMatchObject({ requestId, status: state });
      // A slow change holds the answer to everything else on the lane back, this one too.
      if (fault.kind !== 'delay') {
        expect(await cashier.issueCode(), 'no next shopper yet').toEqual(STILL_SETTLING);
      }
      await world.passUntil(at + settledAfterMs - 1);
      expect(isOpenCard(cashier.card()), 'still to be settled').toBe(true);
      await world.passUntil(at + settledAfterMs);
      await world.pass(world.config.timing.coalesceMs);
      expect(cashier.card()).toMatchObject({
        requestId,
        status: 'VERIFIED',
        origin: 'COMMAND',
        actions: [],
      });
      expect(cashier.quantityOf(ITEMS.coffee)).toBe(1);
      expect(cashier.writes().length - writes, 'one write').toBe(1);
      expectGone(world, a);

      await expectNextShopperClean(world, cashier, TOTAL_900);
      expect(cashier.cards()).toHaveLength(1);
      expect(cashier.writes().length - writes).toBe(1);
      expectUntouched(other, a);
    },
  );

  it('[T14] the caller hangs up and the cashier presses Reset while the approved change is still on its way: the change lands on the old bill alone, the new bill starts empty, and the next shopper starts clean [EC-CALL-13]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    const { requestId } = await sendCoffee(world, a);
    const old = cashier.bill();
    world.setCommitFault(cashier, { kind: 'delay', delayMs: 8_000 });
    const at = world.scheduler.now();
    expect(await cashier.approve()).toEqual(APPLIED);
    world.clearFaults(cashier);
    await caller.hangUp('statusThenSocket');
    await world.passUntil(at + 1_000);

    // Reset takes its turn behind the change, like everything else on the lane.
    const reset = cashier.post(cashier.commands.reset());
    await world.passUntil(at + 7_999);
    expect(reset.result()).toBeNull();
    expect(cashier.bill()).toEqual(old);
    await world.passUntil(at + 8_000);
    expect(await reset.done()).toEqual(APPLIED);
    expect(cashier.card()).toMatchObject({ requestId, status: 'VERIFIED', actions: [] });
    expect(cashier.writes().at(-1)).toMatchObject({
      basketId: old.id,
      generation: old.generation,
    });
    const fresh = cashier.bill();
    expect(fresh.generation).toBeGreaterThan(old.generation);
    expect(fresh).toMatchObject({ revision: 0, lines: [], totalPaise: 0 });
    expectGone(world, a);

    expect(await cashier.loadSample()).toEqual(APPLIED);
    const writes = cashier.writes().length;
    await expectNextShopperClean(world, cashier, TOTAL_1140);
    expect(cashier.bill()).toMatchObject({ id: fresh.id, revision: 1, totalPaise: 114_000 });
    expect(cashier.writes()).toHaveLength(writes);
    expect(caller.heard()).toEqual([]);
    expectUntouched(other, a);
  });

  it.each([
    { call: 'has hung up', hungUp: true, id: 'EC-CALL-13' },
    { call: 'is still up', hungUp: false, id: 'EC-READY-11' },
  ])(
    '[T14] the lane is reset before the lost result of an approved change is settled, and the caller $call: when it is, neither the new bill nor lane B changes, and no call hears of it [$id]',
    async ({ hungUp }) => {
      const { world, a, other } = await openCheckout();
      const { cashier, caller } = a;
      const { requestId } = await sendCoffee(world, a);
      const old = cashier.bill();
      world.setCommitFault(cashier, { kind: 'appliedUnconfirmed' });
      const at = world.scheduler.now();
      expect(await cashier.approve()).toEqual(APPLIED);
      world.clearFaults(cashier);
      if (hungUp) await caller.hangUp('socket');

      expect(await cashier.reset()).toEqual(APPLIED);
      expect(caller.heard()).toEqual(
        hungUp ? [] : [unconfirmedAtLaneEnd('instant coffee'), LANE_RESET],
      );
      expect(cashier.bill().generation).toBeGreaterThan(old.generation);
      expect(await cashier.loadSample()).toEqual(APPLIED);
      const fresh = cashier.bill();
      const writes = cashier.writes().length;
      const updates = cashier.cardFrames(requestId).updates;
      expect(cashier.card()).toMatchObject({ requestId, status: 'APPROVED_PENDING' });
      expect(world.scheduler.now(), 'the result is still to be settled').toBe(at);

      await expectNextShopperClean(world, cashier, TOTAL_1140);
      await caller.hearOut();
      expect(caller.relay.closeInfo(), 'the call is over').not.toBeNull();
      expect(cashier.cardFrames(requestId).updates, 'it has been settled').toBeGreaterThan(updates);
      expect(cashier.card()).toMatchObject({ requestId, status: 'VERIFIED', actions: [] });
      expect(cashier.bill()).toEqual(fresh);
      expect(cashier.writes()).toHaveLength(writes);
      expect(caller.heard()).toEqual([]);
      expectUntouched(other, a);
    },
  );
});

describe('[T14] the end of one call reported more than once', () => {
  /** The callback after the relay session, and the status callback of the number. */
  const CALLBACKS = {
    session: { SessionStatus: 'ended', CallStatus: 'completed' },
    number: { CallStatus: 'completed' },
  } as const;
  const TEARDOWN = ['relay call ended', 'the call session ended', 'call torn down'];

  /** Posts signed callbacks of this call to the server, as the platform does. */
  function platformOf(world: World, caller: Caller): ReturnType<typeof createMockRelayCaller> {
    const { accountSid, signingSecret } = LOCAL_VALUES;
    return createMockRelayCaller({
      target: world.origin,
      publicBaseUrl: PUBLIC_BASE_URL,
      accountSid,
      signingSecret,
      callSid: caller.callSid,
    });
  }

  it.each([
    { first: 'session', second: 'number', socket: 'before', id: 'EC-CALL-09, EC-CALL-10' },
    { first: 'number', second: 'session', socket: 'before', id: 'EC-CALL-09, EC-CALL-10' },
    { first: 'session', second: 'number', socket: 'after', id: 'EC-CALL-09' },
    { first: 'number', second: 'session', socket: 'after', id: 'EC-CALL-09' },
  ] as const)(
    '[T14] the callback of the $first, then that of the $second, with the relay socket closing $socket them: one teardown, and the open request expires once [$id]',
    async ({ first, second, socket }) => {
      const { world, a, other } = await openCheckout();
      const { cashier, caller } = a;
      const card = await sendCoffee(world, a);
      const platform = platformOf(world, caller);
      const teardowns = (): number[] =>
        TEARDOWN.map(
          (message) =>
            world.capture
              .records()
              .filter(({ msg, call }) => msg === message && call === caller.handle).length,
        );
      expect(teardowns()).toEqual([0, 0, 0]);

      if (socket === 'before') await caller.hangUp('socket');
      for (const callback of [first, second]) {
        const answer = await platform.postStatus(CALLBACKS[callback]);
        expect(answer.status).toBe(200);
        await world.settle();
        expect(teardowns(), `after the callback of the ${callback}`).toEqual([1, 1, 1]);
        expectGone(world, a);
      }
      if (socket === 'after') await caller.hangUp('socket');
      await world.pass(10_000);
      platform.close();

      expect(teardowns()).toEqual([1, 1, 1]);
      const statuses = cashier
        .framesOf('CardUpdate')
        .filter((frame) => frame.card.requestId === card.requestId)
        .map((frame) => frame.card.status);
      expect(statuses).toEqual(['DELIVERED', 'EXPIRED']);
      expect(cashier.card()).toMatchObject({ requestId: card.requestId, ...CALL_ENDED });
      expectGone(world, a);
      expectUntouched(other, a);
    },
  );
});

describe('[T14] the caller dials again', () => {
  it('[T14] straight after hanging up with the change made: a new call with the welcome, paired with a new code, that knows the bill and nothing of the call before [EC-CALL-07, EC-CALL-08]', async () => {
    const { world, a, other } = await openCheckout();
    await sendCoffee(world, a);
    expect(await a.cashier.approve()).toEqual(APPLIED);
    expect(a.cashier.card().status).toBe('VERIFIED');
    const bill = a.cashier.bill();
    await a.caller.hangUp('socket');
    expectGone(world, a);

    const again = await expectNextShopperClean(world, a.cashier, TOTAL_900, NUMBER_A);
    expect(again.caller.handle).not.toBe(a.caller.handle);
    expect(a.cashier.bill()).toEqual(bill);
    expect(a.cashier.card().status).toBe('VERIFIED');
    expectUntouched(other, a);
  });
});
