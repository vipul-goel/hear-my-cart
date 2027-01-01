import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  LANE_CANCELLED,
  LANE_RESET,
  NUMBER_A,
  isOpenCard,
  openParty,
  openWorld,
  type HangUp,
  type Party,
  type World,
} from './helpers/index.js';
import {
  ADDED_PAISE,
  ONE_MORE_ITEM,
  ONE_OF_EACH,
  SAMPLE_PAISE,
  UNDECIDED,
  activeLines,
  addition,
  billHeld,
  cardOf,
  expectCardDead,
  send,
  sendUntil,
} from './more-requests-support.js';

/*
 * The call ends, or the lane under it, while an item to be added or a topic is open
 * (docs/TEST_PLAN.md, T14). What nobody has decided ends with it and says why; an addition that was
 * approved is settled on its own lane, and no call hears of it.
 */

const EVERY_STATE = ONE_OF_EACH.flatMap((asked) =>
  UNDECIDED.map((state) => ({ named: asked.named, asked, state })),
);

/** A lane with the sample bill, and a call linked to it that has heard it out. */
async function openCheckout(): Promise<Party & { readonly world: World }> {
  const world = await openWorld();
  return { world, ...(await openParty(world, NUMBER_A)) };
}

describe('[T14] before the cashier has approved', () => {
  const HOW: Readonly<Record<(typeof UNDECIDED)[number], HangUp>> = {
    QUEUED: 'status',
    DELIVERED: 'socketThenStatus',
    DISCUSS: 'statusThenSocket',
  };

  it.each(EVERY_STATE)(
    '[T14] $named, $state, and the caller hangs up: it expires because the call ended, its card has no control left, the bill is as it was and nobody is told',
    async ({ asked, state }) => {
      const { world, cashier, caller } = await openCheckout();
      const bill = billHeld(world, cashier);
      const card = await sendUntil(world, cashier, asked, state);
      await caller.hearEverythingOut();
      caller.heard();

      await caller.hangUp(HOW[state]);
      expect(world.services.pairing.linkOf(caller.handle)).toBeNull();
      expect(cardOf(cashier, card.requestId)).toMatchObject({
        status: 'EXPIRED',
        expiredReason: 'callEnded',
        actions: [],
      });
      expect(world.services.requests.openCards(cashier.lane)).toEqual([]);
      await expectCardDead(cashier, card);
      await world.pass(130_000);
      expect(cashier.card()).toMatchObject({ status: 'EXPIRED', expiredReason: 'callEnded' });
      expect(billHeld(world, cashier)).toEqual(bill);
      expect(caller.heard()).toEqual([]);
    },
  );

  it.each(
    EVERY_STATE.flatMap((row) => [
      {
        ...row,
        ending: 'Reset',
        press: 'reset',
        reason: 'laneReset',
        closing: LANE_RESET,
      } as const,
      {
        ...row,
        ending: 'End before Ready',
        press: 'end',
        reason: 'laneCancelled',
        closing: LANE_CANCELLED,
      } as const,
    ]),
  )(
    '[T14] $named, $state, and the cashier presses $ending: it expires as $reason, no old control acts on it or on the next bill, and the call is told and ends',
    async ({ asked, state, press, reason, closing }) => {
      const { world, cashier, caller } = await openCheckout();
      const card = await sendUntil(world, cashier, asked, state);
      await caller.hearEverythingOut();
      caller.heard();

      expect(await cashier[press]()).toEqual(APPLIED);
      expect(cardOf(cashier, card.requestId)).toMatchObject({
        status: 'EXPIRED',
        expiredReason: reason,
        actions: [],
      });
      expect(world.services.requests.openCards(cashier.lane)).toEqual([]);
      expect(caller.heard().at(-1)).toBe(closing);
      await caller.hearEverythingOut();
      expect(caller.ended()).toBe(true);

      if (press === 'end') expect(await cashier.reset()).toEqual(APPLIED);
      expect(cashier.bill().generation).toBeGreaterThan(card.generation);
      expect(await cashier.loadSample()).toEqual(APPLIED);
      const next = billHeld(world, cashier);
      await expectCardDead(cashier, card);
      await world.pass(130_000);
      expect(billHeld(world, cashier)).toEqual(next);
      expect(next.totalPaise).toBe(SAMPLE_PAISE);
      expect(cardOf(cashier, card.requestId)).toMatchObject({ expiredReason: reason });
      expect(caller.heard()).toEqual([]);
    },
  );
});

describe('[T14] after the cashier has approved the addition', () => {
  it.each([
    { state: 'APPROVED_PENDING', how: 'dropped', delayMs: 6_000, hangUpAfterMs: 1_000 },
    { state: 'UNCERTAIN', how: 'socket', delayMs: 20_000, hangUpAfterMs: 15_000 },
  ] as const)(
    '[T14] $state with its write still on the way, and the caller hangs up: it does not expire, and it is done once the item is on the bill, with one write and without a word',
    async ({ state, how, delayMs, hangUpAfterMs }) => {
      const { world, cashier, caller } = await openCheckout();
      const { requestId } = await send(world, cashier, addition(2));
      await caller.hearEverythingOut();
      const writes = cashier.writes().length;
      world.setCommitFault(cashier, { kind: 'delay', delayMs });
      const at = world.now();
      expect(await cashier.approve()).toEqual(APPLIED);
      world.clearFaults(cashier);
      await world.passUntil(at + hangUpAfterMs);
      caller.heard();

      await caller.hangUp(how);
      expect(cashier.card()).toMatchObject({ requestId, status: state, expiredReason: null });
      await world.passUntil(at + delayMs - 1);
      expect(isOpenCard(cashier.card()), 'still to be settled').toBe(true);
      expect(activeLines(world, cashier)).toEqual([]);
      await world.passUntil(at + delayMs);
      expect(cashier.card()).toMatchObject({ requestId, status: 'VERIFIED', origin: 'COMMAND' });
      await world.pass(130_000);
      expect(cashier.card()).toMatchObject({ requestId, status: 'VERIFIED', origin: 'COMMAND' });
      expect(activeLines(world, cashier).map(({ quantity }) => quantity)).toEqual([2]);
      expect(billHeld(world, cashier).totalPaise).toBe(SAMPLE_PAISE + 2 * ADDED_PAISE);
      expect(cashier.writes().length - writes).toBe(1);
      expect(caller.heard()).toEqual([]);
    },
  );

  it('[T14] the item was added, its confirmation lost, and the caller hangs up: the request is settled by what the register shows, and the item is not added again', async () => {
    const { world, cashier, caller } = await openCheckout();
    const { requestId } = await send(world, cashier, ONE_MORE_ITEM);
    await caller.hearEverythingOut();
    caller.heard();
    const writes = cashier.writes().length;
    world.setCommitFault(cashier, { kind: 'appliedUnconfirmed' });
    expect(await cashier.approve()).toEqual(APPLIED);
    world.clearFaults(cashier);
    await caller.hangUp('status');
    expect(isOpenCard(cashier.card())).toBe(true);
    await world.pass(60_000);
    expect(cashier.card()).toMatchObject({ requestId, status: 'VERIFIED', origin: 'COMMAND' });
    expect(activeLines(world, cashier)).toHaveLength(1);
    expect(cashier.writes().length - writes).toBe(1);
  });

  it('[T14] the caller hangs up and the cashier presses Reset while the write is on its way: the item lands on the old bill alone, and the new bill stays empty', async () => {
    const { world, cashier, caller } = await openCheckout();
    const { requestId, generation } = await send(world, cashier, ONE_MORE_ITEM);
    await caller.hearEverythingOut();
    caller.heard();
    world.setCommitFault(cashier, { kind: 'delay', delayMs: 8_000 });
    expect(await cashier.approve()).toEqual(APPLIED);
    world.clearFaults(cashier);
    await caller.hangUp('socket');
    const reset = cashier.post(cashier.commands.reset());
    await world.pass(8_000);
    expect(await reset.done()).toEqual(APPLIED);
    expect(cardOf(cashier, requestId)).toMatchObject({ status: 'VERIFIED', actions: [] });
    expect(cashier.writes().at(-1)).toMatchObject({ generation });
    await world.pass(60_000);
    const fresh = billHeld(world, cashier);
    expect(fresh.generation).toBeGreaterThan(generation);
    expect(fresh).toMatchObject({ revision: 0, lines: [], totalPaise: 0 });
  });
});
