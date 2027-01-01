import { isAddition } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { APPLIED, NUMBER_A, hearUntilSilent, openParty, openWorld } from './helpers/index.js';
import {
  ADDED_PAISE,
  BOTH_KINDS,
  ONE_MORE_ITEM,
  ONE_OF_EACH,
  REQUEST_LIFE_MS,
  REQUEST_OPEN,
  SAMPLE_PAISE,
  SOME_TOPICS,
  UNDECIDED,
  activeLines,
  billHeld,
  expectCardDead,
  laneWithSample,
  requestOf,
  send,
  sendUntil,
  topicAlone,
} from './more-requests-support.js';

/*
 * Ready, End and the two minutes a request has, for an item to be added and for a topic
 * (docs/TEST_PLAN.md, T11). Both block as any other request does, and a topic changes nothing of a
 * bill that is marked ready.
 */

describe('[T11] Ready while the request is open', () => {
  it.each(
    ONE_OF_EACH.flatMap((asked) =>
      UNDECIDED.map((state) => ({ named: asked.named, asked, state })),
    ),
  )(
    '[T11] $named, $state: Ready is refused and the basket stays as it was; once the request has closed, Ready works',
    async ({ asked, state }) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      const card = await sendUntil(world, cashier, asked, state);
      const bill = billHeld(world, cashier);
      expect(await cashier.ready()).toEqual(REQUEST_OPEN);
      expect(await cashier.ready(), 'and again').toEqual(REQUEST_OPEN);
      expect(billHeld(world, cashier)).toEqual(bill);
      expect(cashier.card()).toEqual(card);

      const close = isAddition(card) ? cashier.decline() : cashier.closeReview();
      expect(await close).toEqual(APPLIED);
      expect(await cashier.ready()).toEqual(APPLIED);
      expect(billHeld(world, cashier)).toMatchObject({ state: 'READY', totalPaise: SAMPLE_PAISE });
    },
  );

  it.each([...ONE_OF_EACH, topicAlone('payment')])(
    '[T11] $named, with a call on the lane: the caller is told once that Ready was refused, in words that name no payment, and not again for the next attempt',
    async (asked) => {
      const world = await openWorld();
      const { cashier, caller } = await openParty(world, NUMBER_A);
      await send(world, cashier, asked);
      await caller.hearEverythingOut();
      caller.heard();
      expect(await cashier.ready()).toEqual(REQUEST_OPEN);
      await hearUntilSilent(world, caller);
      const said = caller.heard();
      expect(said).toEqual([
        expect.stringMatching(/^Your basket cannot be marked ready yet, .* is still open\./),
      ]);
      expect(said.filter((line) => /\b(?:paid|pay|paying|payments?)\b/i.test(line))).toEqual([]);
      expect(await cashier.ready()).toEqual(REQUEST_OPEN);
      await hearUntilSilent(world, caller);
      expect(caller.heard()).toEqual([]);
    },
  );

  it('[T11] an approved addition that waits for the register: Ready is refused until the item is on the bill', async () => {
    const world = await openWorld();
    const cashier = await laneWithSample(world);
    await send(world, cashier, ONE_MORE_ITEM);
    world.setCommitFault(cashier, { kind: 'delay', delayMs: 5_000 });
    expect(await cashier.approve()).toEqual(APPLIED);
    world.clearFaults(cashier);
    expect(cashier.card().status).toBe('APPROVED_PENDING');
    expect(await cashier.ready()).toEqual(REQUEST_OPEN);
    await world.pass(5_000);
    expect(cashier.card().status).toBe('VERIFIED');
    expect(billHeld(world, cashier).state, 'the refused Ready takes no effect later').toBe(
      'SCANNING',
    );
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(billHeld(world, cashier).totalPaise).toBe(SAMPLE_PAISE + ADDED_PAISE);
  });
});

describe('[T11] a request sent on a basket that is marked ready', () => {
  it.each(BOTH_KINDS)(
    '[T11] $named: the basket stays ready, End is refused until the request closes, and then the checkout can end',
    async (asked) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      expect(await cashier.ready()).toEqual(APPLIED);
      const bill = billHeld(world, cashier);
      const card = await send(world, cashier, asked);
      expect(billHeld(world, cashier)).toEqual(bill);
      expect(await cashier.end()).toEqual(REQUEST_OPEN);
      expect(await cashier.discuss()).toEqual(APPLIED);
      expect(await cashier.end()).toEqual(REQUEST_OPEN);
      expect(billHeld(world, cashier)).toEqual(bill);
      expect(cashier.card()).toMatchObject({ requestId: card.requestId, status: 'DISCUSS' });

      const close = isAddition(card) ? cashier.decline() : cashier.closeReview();
      expect(await close).toEqual(APPLIED);
      expect(billHeld(world, cashier), 'still ready').toEqual(bill);
      expect(await cashier.end()).toEqual(APPLIED);
      expect(billHeld(world, cashier)).toMatchObject({
        state: 'CLOSED',
        totalPaise: SAMPLE_PAISE,
      });
    },
  );

  it('[T11] an addition approved on a basket marked ready: the basket is back to scanning with the item on it, and has to be marked ready again with the new total', async () => {
    const world = await openWorld();
    const cashier = await laneWithSample(world);
    expect(await cashier.ready()).toEqual(APPLIED);
    await send(world, cashier, ONE_MORE_ITEM);
    expect(await cashier.approve()).toEqual(APPLIED);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    const withItem = { state: 'SCANNING', totalPaise: SAMPLE_PAISE + ADDED_PAISE };
    expect(billHeld(world, cashier)).toMatchObject(withItem);
    expect(cashier.bill(), 'on the screen').toMatchObject(withItem);
    expect(activeLines(world, cashier)).toHaveLength(1);
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(await cashier.end()).toEqual(APPLIED);
    expect(billHeld(world, cashier)).toMatchObject({ ...withItem, state: 'CLOSED' });
  });
});

describe('[T11] the two minutes a request has', () => {
  it.each(
    ONE_OF_EACH.flatMap((asked) =>
      UNDECIDED.map((state) => ({ named: asked.named, asked, state })),
    ),
  )(
    '[T11] $named, $state: it expires 120 seconds after it was sent and not a millisecond before, with the reason on the card and no control left',
    async ({ asked, state }) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      const bill = billHeld(world, cashier);
      const writes = cashier.writes().length;
      // No time passes between the sending and the state.
      const sentAt = world.now();
      const card = await sendUntil(world, cashier, asked, state);
      expect(world.now()).toBe(sentAt);
      await world.passUntil(sentAt + REQUEST_LIFE_MS - 1);
      expect(cashier.card()).toEqual(card);
      await world.pass(1);
      expect(cashier.card()).toMatchObject({
        requestId: card.requestId,
        status: 'EXPIRED',
        expiredReason: 'timeout',
        actions: [],
      });
      expect(requestOf(world, cashier, card.requestId)).toMatchObject({
        status: 'EXPIRED',
        expiredReason: 'timeout',
      });
      await expectCardDead(cashier, card);
      expect(billHeld(world, cashier)).toEqual(bill);
      expect(cashier.writes()).toHaveLength(writes);
      expect(await cashier.ready(), 'nothing blocks it any more').toEqual(APPLIED);
    },
  );

  it.each([ONE_MORE_ITEM, ...SOME_TOPICS.slice(0, 2)])(
    '[T11] $named: Check with shopper at 100 seconds gives it no more time',
    async (asked) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      const sentAt = world.now();
      await send(world, cashier, asked);
      await world.passUntil(sentAt + 100_000);
      expect(await cashier.discuss()).toEqual(APPLIED);
      await world.passUntil(sentAt + REQUEST_LIFE_MS - 1);
      expect(cashier.card().status).toBe('DISCUSS');
      await world.pass(1);
      expect(cashier.card()).toMatchObject({ status: 'EXPIRED', expiredReason: 'timeout' });
    },
  );
});
