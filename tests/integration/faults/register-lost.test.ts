import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  APPROVED_WAITING,
  COFFEE_READBACK,
  DRAFT_TIMED_OUT,
  FEED_LOST,
  ITEMS,
  NUMBER_C,
  ONE_COFFEE,
  ON_SCREEN,
  READBACK_WITHHELD,
  SENDING,
  TOTAL_STALE,
  UNCERTAIN_LINE,
  askAndSend,
  askFor,
  billNowShows,
  expectOutcomeOnce,
  expectUntouched,
  markLane,
  openTwoLanes,
  totalLine,
  type Cashier,
  type LaneMark,
  type Party,
  type World,
} from '../staffed/helpers/index.js';
import {
  UNCERTAIN_AFTER_MS,
  expectLinked,
  expectOver,
  writesSince,
} from './helpers/after-fault.js';
import { PAIR_AGAIN_ANSWER } from './helpers/platform-answer.js';

/*
 * The register goes away at the worst moment (docs/TEST_PLAN.md, T08, T13 and T14;
 * docs/FEATURES.md, F07 and F08; docs/EDGE_CASES.md, EC-FRESH-01, EC-FRESH-03 and EC-FRESH-10):
 * while an approved change is on its way, while a request is being read back, and together with the
 * call's own connection. The call of lane B is linked all the while and must notice nothing.
 *
 * The drop of the register with a request that waits for a decision is in
 * tests/integration/staffed/t14-lane-lost.test.ts, and an approval on a lane already out of date in
 * tests/integration/staffed/t13-stale-source.test.ts.
 */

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

/** The cards the register was sent on this connection, oldest first, by status. */
function cardStatusesOn(cashier: Cashier, connection: number): string[] {
  return cashier
    .received()
    .filter((entry) => entry.connection === connection)
    .flatMap(({ frame }) =>
      frame.type === 'Card' || frame.type === 'CardUpdate' ? [frame.card.status] : [],
    );
}

describe('[T08] the register’s socket drops while an approved change is on its way', () => {
  it.each([
    {
      when: 'after the change was made',
      commitMs: 40_000,
      backMs: 60_000,
      statusAtReconnect: 'VERIFIED',
    },
    {
      when: 'before the change is made',
      commitMs: 60_000,
      backMs: 40_000,
      statusAtReconnect: 'UNCERTAIN',
    },
  ] as const)(
    '[T08] [T13] and comes back $when: the caller hears that it waits, that it cannot be confirmed and that the connection is lost, and nothing is claimed until the register is back and shows the change; then the outcome is said once, for one write and one card [EC-FRESH-10, EC-APPR-03]',
    async ({ commitMs, backMs, statusAtReconnect }) => {
      const { world, a, other } = await openCheckout();
      const { cashier, caller } = a;
      const { staleAfterMs } = world.config.timing;
      const { requestId } = await askAndSend(world, a, ONE_COFFEE);
      await caller.hearOut();
      const writes = cashier.writes().length;
      world.setCommitFault(cashier, { kind: 'delay', delayMs: commitMs });
      const at = world.scheduler.now();
      expect(await cashier.approve()).toEqual(APPLIED);
      world.clearFaults(cashier);
      // The last heartbeat comes with the approval: from here the register sends nothing.
      await cashier.beat();
      await cashier.disconnect();

      await world.passUntil(at + UNCERTAIN_AFTER_MS);
      expect(caller.heard()).toEqual([APPROVED_WAITING, UNCERTAIN_LINE]);
      await world.passUntil(at + staleAfterMs);
      expect(caller.heard()).toEqual([FEED_LOST]);
      await caller.hearOut();
      const { requests, store } = world.services;
      const scope = { basketId: cashier.bill().id, generation: cashier.bill().generation };

      await world.passUntil(at + Math.min(commitMs, backMs));
      if (commitMs < backMs) {
        // The change is in the register, and no fresh bill has shown it.
        expect(store.current(cashier.lane)?.basket.totalPaise).toBe(90_000);
        expect(requests.request(scope, requestId)?.status, 'not verified').toBe('UNCERTAIN');
        expect(await caller.press('3'), 'no total either').toEqual([TOTAL_STALE]);
        await caller.hearOut();
        await world.passUntil(at + backMs);
        expect(requests.request(scope, requestId)?.status, 'still not').toBe('UNCERTAIN');
      }
      expect(caller.heard(), 'no word of the change').toEqual([]);
      expectLinked(world, a);

      await cashier.connect();
      expect(cashier.cards(), 'one card').toHaveLength(1);
      expect(cardStatusesOn(cashier, 2).at(-1)).toBe(statusAtReconnect);
      expect(cardStatusesOn(cashier, 2).filter((status) => status === 'VERIFIED')).toHaveLength(
        statusAtReconnect === 'VERIFIED' ? 1 : 0,
      );
      if (statusAtReconnect === 'UNCERTAIN') {
        expect(await caller.press('3'), 'the bill as it still is').toEqual([totalLine(114_000)]);
        await caller.hearOut();
        await world.passUntil(at + commitMs);
      }
      expect(cashier.card()).toMatchObject({ requestId, status: 'VERIFIED', origin: 'COMMAND' });
      await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
      expect(cashier.quantityOf(ITEMS.coffee)).toBe(1);
      expect(writesSince(cashier, writes), 'one write').toBe(1);
      expect(await caller.press('3')).toEqual([totalLine(90_000)]);
      expectLinked(world, a);
      expectUntouched(other, a);
    },
  );
});

describe('[T13] the heartbeats stop while a request is read back', () => {
  /** The caller asks for one coffee, and the lane goes out of date in the middle of the readback. */
  async function loseTheRegisterDuringAReadback(world: World, a: Party): Promise<void> {
    a.cashier.stopHeartbeats();
    await world.pass(world.config.timing.staleAfterMs - 5_000);
    await askFor(world, a, ONE_COFFEE);
    await world.pass(5_000);
    expect(a.caller.heard()).toEqual([FEED_LOST]);
    expect(a.caller.playing(), 'the readback is still playing').toEqual([
      COFFEE_READBACK,
      FEED_LOST,
    ]);
  }

  it('[T13] and start again before it ends: the caller hears the notice and no other word of it, and a fresh 1 after the readback sends one card, which is approved and heard as ever [EC-FRESH-01, EC-FRESH-03]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    await loseTheRegisterDuringAReadback(world, a);
    await cashier.startHeartbeats();
    // As built: nothing is said when the heartbeats return.
    expect(caller.heard(), 'that the lane is back is not said by itself').toEqual([]);
    await caller.hearReadbackOut();
    expect(caller.heard()).toEqual([]);
    expect(cashier.cards(), 'a readback sends nothing').toEqual([]);

    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    await caller.hearOut();
    expect(cashier.cards()).toHaveLength(1);
    expect(await cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expectLinked(world, a);
    expectUntouched(other, a);
  });

  it('[T13] and stay away: 7 does not read the request back, the request times out with nothing sent, and once the heartbeats are back the caller hears the total and can ask, send and be approved as ever [EC-FRESH-01, EC-FRESH-03]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    await loseTheRegisterDuringAReadback(world, a);
    await caller.hearReadbackOut();
    expect(await caller.press('7'), 'no readback of a bill out of date').toEqual([
      READBACK_WITHHELD,
    ]);
    await caller.hearOut();
    await world.pass(45_000);
    expect(caller.heard()).toEqual([DRAFT_TIMED_OUT]);
    await caller.hearOut();
    expect(await caller.press('3')).toEqual([TOTAL_STALE]);
    await caller.hearOut();
    expect(cashier.cards(), 'nothing was sent').toEqual([]);

    await cashier.startHeartbeats();
    // As built: nothing is said when the heartbeats return.
    expect(caller.heard()).toEqual([]);
    expect(await caller.press('3')).toEqual([totalLine(114_000)]);
    await caller.hearOut();
    await askAndSend(world, a, ONE_COFFEE);
    await caller.hearOut();
    expect(cashier.cards()).toHaveLength(1);
    expect(await cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expectLinked(world, a);
    expectUntouched(other, a);
  });
});

describe('[T14] the register and the call lose their connections together', () => {
  it.each([
    { state: 'DELIVERED', approved: false, ends: 'EXPIRED', expiredReason: 'callEnded' },
    { state: 'APPROVED_PENDING', approved: true, ends: 'VERIFIED', expiredReason: null },
  ] as const)(
    '[T14] with the request $state: the call is over and told so by the platform; the register that comes back finds its lane free and the request $ends, and takes the next shopper [EC-CALL-12, EC-CALL-15]',
    async ({ approved, ends, expiredReason }) => {
      const { world, a, other } = await openCheckout();
      const { cashier, caller } = a;
      const { requests } = world.services;
      const card = await askAndSend(world, a, ONE_COFFEE);
      await caller.hearOut();
      const writes = cashier.writes().length;
      const at = world.scheduler.now();
      if (approved) {
        world.setCommitFault(cashier, { kind: 'delay', delayMs: 20_000 });
        expect(await cashier.approve()).toEqual(APPLIED);
        world.clearFaults(cashier);
      }
      await cashier.disconnect();
      const answer = await caller.hangUp('dropped');
      expect(answer?.body).toMatch(PAIR_AGAIN_ANSWER);
      expectOver(world, a);

      await world.passUntil(at + 30_000);
      expectOver(world, a);
      await cashier.connect();
      expectOver(world, a);
      // As built: a request that ended while the register was away is on no card when it comes back.
      // One that was still open is settled then, on its one card.
      expect(cashier.cards().map(({ status }) => status)).toEqual(approved ? [ends] : []);
      const { id: basketId, generation } = cashier.bill();
      expect(requests.request({ basketId, generation }, card.requestId)).toMatchObject({
        status: ends,
        expiredReason,
      });
      expect(requests.openCards(cashier.lane)).toEqual([]);
      expect(writesSince(cashier, writes)).toBe(approved ? 1 : 0);
      expect((await cashier.approve(card)).outcome, 'a late click').toBe('rejected');

      const next = await world.pair(cashier, await world.dial(NUMBER_C));
      await next.caller.hearEverythingOut();
      expect(await next.caller.press('3')).toEqual([totalLine(approved ? 90_000 : 114_000)]);
      await next.caller.hearOut();
      await world.pass(world.config.timing.staleAfterMs);
      expect(next.caller.heard(), 'nothing of the shopper before').toEqual([]);
      expectLinked(world, next);
      expectUntouched(other, a);
    },
  );
});
