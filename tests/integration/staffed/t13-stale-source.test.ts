import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  APPROVED_WAITING,
  DECLINED_BILL_UNAVAILABLE,
  FEED_LOST,
  ITEMS,
  ONE_COFFEE,
  READY_TOTAL_STALE,
  TOTAL_STALE,
  UNCERTAIN_LINE,
  askAndSend,
  billNowShows,
  expectOutcomeOnce,
  expectUntouched,
  hearUntilSilent,
  markLane,
  openTwoLanes,
  type LaneMark,
  type Party,
  type World,
} from './helpers/index.js';

/*
 * The cashier acts while the register sends no heartbeat (docs/TEST_PLAN.md, T13; docs/TRD.md,
 * section 6.4; docs/FEATURES.md, F07). Source health comes from the heartbeat alone, so a command
 * that still arrives on the register socket is carried out and makes nothing fresh. The call of lane
 * B, whose register goes on sending, is linked all the while and must hear and show nothing of it.
 */

/* The totals of lane A's bill as the call says them, each written out by hand. */
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_900 = 'Your current total is nine hundred rupees.';
const REVIEW_1140 =
  'Your basket is marked ready for checkout. Four different items are on your bill, five units in all. Your current total is one thousand one hundred forty rupees. Shall I read every item?';

/** A number said in words or digits: a count, an amount, anything of a bill. */
const NUMBER_SAID =
  /\d|₹|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|\w+ty|hundred|thousand|rupees?)\b/i;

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

/** The heartbeats of the lane stop, and the caller has heard the notice of it out. */
async function loseSource(world: World, { cashier, caller }: Party): Promise<void> {
  cashier.stopHeartbeats();
  await world.pass(world.config.timing.staleAfterMs);
  expect(caller.heard()).toEqual([FEED_LOST]);
  await caller.hearOut();
  expect(await caller.press('3')).toEqual([TOTAL_STALE]);
  await caller.hearOut();
  expect(world.services.store.current(cashier.lane)?.basket.sourceHealth).toBe('stale');
}

/** The lines with a number in them, of those the call has said after its first so many. */
function numbersSaidSince({ caller }: Party, lines: number): string[] {
  return caller
    .lines()
    .slice(lines)
    .filter((line) => NUMBER_SAID.test(line));
}

/** What is playing is heard out, and nothing follows it but what is read of the bill. */
async function expectSilence(world: World, { caller }: Party): Promise<void> {
  await hearUntilSilent(world, caller);
  expect(caller.heard(), 'nothing more is said').toEqual([]);
}

describe('[T13] the repeat key after the register stopped sending heartbeats', () => {
  // The notice is no answer, so the total stays what 7 repeats, however much of the notice was heard.
  it.each([
    { order: 'was heard out before the notice, and the notice too', heardOut: true },
    { order: 'was still playing when the notice came', heardOut: false },
  ])(
    '[T13] 7 does not say an old total again: the total $order, and 7 says in words that it is unavailable, with no amount; once the heartbeats are back, 7 gives the total of the bill as it then is [EC-FRESH-11]',
    async ({ heardOut }) => {
      const { world, a, other } = await openCheckout();
      const { cashier, caller } = a;
      const { staleAfterMs } = world.config.timing;
      cashier.stopHeartbeats();
      if (!heardOut) await world.pass(staleAfterMs - 1_000);
      expect(await caller.press('3'), 'the source is still live').toEqual([TOTAL_1140]);
      if (heardOut) await caller.hearOut();
      const said = caller.lines().length;

      await world.pass(heardOut ? staleAfterMs : 1_000);
      expect(caller.heard()).toEqual([FEED_LOST]);
      expect(caller.playing()).toEqual(heardOut ? [FEED_LOST] : [TOTAL_1140, FEED_LOST]);
      if (heardOut) await caller.hearOut();
      expect(await caller.press('7')).toEqual([TOTAL_STALE]);
      await expectSilence(world, a);
      expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
      await expectSilence(world, a);
      expect(await caller.press('7'), 'a repeat of the refusal').toEqual([TOTAL_STALE]);
      await expectSilence(world, a);
      expect(numbersSaidSince(a, said)).toEqual([]);

      await cashier.startHeartbeats();
      await world.pass(world.config.timing.alertQuietMs);
      // A total that was playing when the facts were lost is corrected by itself once they are back.
      expect(caller.heard()).toEqual(heardOut ? [] : [TOTAL_900]);
      await expectSilence(world, a);
      expect(await caller.press('7')).toEqual([TOTAL_900]);
      expectUntouched(other, a);
    },
  );
});

describe('[T13] the cashier acts while the register sends no heartbeat', () => {
  it('[T13] a decline is told without any quantity or amount, and once; the total is withheld until the heartbeats are back [EC-FRESH-09]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    await askAndSend(world, a, ONE_COFFEE);
    await caller.hearOut();
    const said = caller.lines().length;
    await loseSource(world, a);

    expect(await cashier.decline()).toEqual(APPLIED);
    expect(cashier.card().status).toBe('DECLINED');
    expect(caller.heard()).toEqual([DECLINED_BILL_UNAVAILABLE]);
    await expectSilence(world, a);
    expect(await caller.press('3'), 'a command is no heartbeat').toEqual([TOTAL_STALE]);
    await caller.hearOut();
    expect(numbersSaidSince(a, said)).toEqual([]);

    await cashier.startHeartbeats();
    await expectSilence(world, a);
    expect(await caller.press('3')).toEqual([TOTAL_1140]);
    expectUntouched(other, a);
  });

  it('[T13] a change committed while the source is stale is not claimed until a fresh snapshot shows it; then the outcome is told once [EC-FRESH-10]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    await askAndSend(world, a, ONE_COFFEE);
    await caller.hearOut();
    await loseSource(world, a);

    expect(await cashier.approve()).toEqual(APPLIED);
    const at = world.scheduler.now();
    expect(cashier.quantityOf(ITEMS.coffee), 'the register has made the change').toBe(1);
    expect(cashier.card().status, 'not verified by a stale snapshot').toBe('APPROVED_PENDING');
    await world.passUntil(at + 2_000);
    expect(caller.heard()).toEqual([APPROVED_WAITING]);
    await caller.hearOut();
    expect(await caller.press('3')).toEqual([TOTAL_STALE]);
    expect(cashier.card().status).toBe('APPROVED_PENDING');

    await cashier.startHeartbeats();
    await world.pass(world.config.timing.coalesceMs);
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([billNowShows('one packet', 90_000)]);
    await expectSilence(world, a);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(await caller.press('3')).toEqual([TOTAL_900]);
    expectUntouched(other, a);
  });

  it('[T13] a change committed while the source stays stale for longer than the call waits is told as not confirmed; the heartbeat that comes after it brings the outcome, once [EC-FRESH-10]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    await askAndSend(world, a, ONE_COFFEE);
    await caller.hearOut();
    await loseSource(world, a);

    expect(await cashier.approve()).toEqual(APPLIED);
    const at = world.scheduler.now();
    await world.passUntil(at + 2_000);
    expect(caller.heard()).toEqual([APPROVED_WAITING]);
    await caller.hearOut();
    await world.passUntil(at + 9_999);
    expect(caller.heard()).toEqual([]);
    await world.passUntil(at + 10_000);
    expect(caller.heard()).toEqual([UNCERTAIN_LINE]);
    expect(cashier.card().status).toBe('UNCERTAIN');
    await caller.hearOut();
    await world.pass(60_000);
    expect(caller.heard()).toEqual([]);
    expect(cashier.card().status).toBe('UNCERTAIN');

    await cashier.startHeartbeats();
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expectUntouched(other, a);
  });

  it('[T13] Ready gives no review total while the source is stale; once the heartbeats are back, 7 gives the review total of the bill [EC-FRESH-13]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    await loseSource(world, a);
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([READY_TOTAL_STALE]);
    expect(await caller.press('7')).toEqual([READY_TOTAL_STALE]);
    await expectSilence(world, a);

    await cashier.startHeartbeats();
    expect(await caller.press('7')).toEqual([REVIEW_1140]);
    await expectSilence(world, a);
    expect(cashier.bill()).toMatchObject({ state: 'READY', totalPaise: 114_000 });
    expectUntouched(other, a);
  });
});
