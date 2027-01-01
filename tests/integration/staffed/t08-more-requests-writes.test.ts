import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  APPROVED_WAITING,
  ITEMS,
  NUMBER_A,
  UNCERTAIN_LINE,
  hearUntilSilent,
  inWords,
  openParty,
  openWorld,
} from './helpers/index.js';
import {
  ADDED,
  ADDED_PAISE,
  GIVE_UP_MS,
  NOT_ALLOWED,
  ONE_MORE_ITEM,
  REQUEST_OPEN,
  SAMPLE_PAISE,
  SOME_TOPICS,
  activeLines,
  addition,
  billHeld,
  cardOf,
  expectCardDead,
  expectNothingTrapped,
  expectShownBeforeClaimed,
  laneWithSample,
  requestOf,
  send,
  statusesShown,
  trapSecondWrite,
  trapWrites,
} from './more-requests-support.js';

/*
 * What the register makes of an item to be added, and that it makes nothing of a topic
 * (docs/TEST_PLAN.md, T08): one write for one approval, no success before the bill shows it, and no
 * write sent a second time, with a register that is quick, slow, refuses, or never confirms.
 */

/** After an approval, when a slow register is told to the caller. */
const NOTICE_MS = 2_000;
/** Far longer than a request can wait for the register before it is uncertain. */
const SLOW_MS = 40_000;

/** Any line that says that the register has made a change. */
const CLAIM = /\b(?:bill (?:now|already) shows|confirmed your|(?:was|has been|is now) added)\b/i;

describe('[T08] an item added by the approval of its card', () => {
  it.each([1, 3, 99])(
    '[T08] %i filter coffee: one write, one active line with that quantity at the price of the store and no discount, a total that has grown by just that, and the card done by its command after the bill shows it',
    async (quantity) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      const card = await send(world, cashier, addition(quantity));
      const before = billHeld(world, cashier);
      const writes = cashier.writes().length;

      expect(await cashier.approve(card)).toEqual(APPLIED);
      const lines = activeLines(world, cashier);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        sku: 'COF-F',
        size: '200 g',
        quantity,
        unitPricePaise: ADDED_PAISE,
        discountPaise: 0,
        extendedNetPaise: quantity * ADDED_PAISE,
      });
      const after = billHeld(world, cashier);
      expect(after.totalPaise).toBe(SAMPLE_PAISE + quantity * ADDED_PAISE);
      expect(after.revision).toBe(before.revision + 1);
      expect(
        after.lines.filter(({ sku }) => sku !== ADDED.sku),
        'the lines that were there',
      ).toEqual(before.lines);

      expect(cardOf(cashier, card.requestId)).toMatchObject({
        status: 'VERIFIED',
        origin: 'COMMAND',
        actions: [],
      });
      expect(statusesShown(cashier, card.requestId)).toEqual([
        'QUEUED',
        'DELIVERED',
        'APPROVED_PENDING',
        'VERIFIED',
      ]);
      expectShownBeforeClaimed(cashier, card.requestId);
      const made = cashier.writes().slice(writes);
      expect(made.map(({ payload }) => payload.commandId)).toEqual([
        requestOf(world, cashier, card.requestId).commandId,
      ]);
      expect(cashier.quantityOf(ADDED), 'on the screen').toBe(quantity);

      await expectCardDead(cashier, card);
      await world.pass(60_000);
      expect(billHeld(world, cashier), 'nothing comes after it').toEqual(after);
    },
  );

  it('[T08] filter coffee that was scanned and taken off before the request: the approval gives it a line of its own with the quantity asked for, and the line that was taken off stays at zero', async () => {
    const world = await openWorld();
    const cashier = await laneWithSample(world);
    expect(await cashier.scan(ADDED)).toEqual(APPLIED);
    const old = cashier.line(ADDED).lineId;
    expect(await cashier.setQuantity(ADDED, 0)).toEqual(APPLIED);
    const card = await send(world, cashier, addition(2));
    const writes = cashier.writes().length;

    expect(await cashier.approve(card)).toEqual(APPLIED);
    const [line, ...others] = activeLines(world, cashier);
    expect(others).toEqual([]);
    expect(line?.quantity).toBe(2);
    expect(line?.lineId).not.toBe(old);
    const kept = billHeld(world, cashier).lines.find(({ lineId }) => lineId === old);
    expect(kept?.quantity).toBe(0);
    expect(billHeld(world, cashier).totalPaise).toBe(SAMPLE_PAISE + 2 * ADDED_PAISE);
    expect(cashier.writes().length - writes).toBe(1);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
  });

  it('[T08] "Reviewed, no change" does not close a request to add an item: it is refused and the request is as it was', async () => {
    const world = await openWorld();
    const cashier = await laneWithSample(world);
    const card = await send(world, cashier, ONE_MORE_ITEM);
    expect(await cashier.closeReview(card)).toEqual(NOT_ALLOWED);
    expect(cashier.card()).toEqual(card);
    expect(requestOf(world, cashier, card.requestId).status).toBe('DELIVERED');
  });
});

describe('[T08] an item to be added, and a register that is slow, refuses or does not confirm', () => {
  it('[T08] a write that takes longer than 10 seconds: pending, at 10 seconds uncertain with Ready refused, and done once the write has landed, with nothing claimed before', async () => {
    const world = await openWorld();
    const cashier = await laneWithSample(world);
    const card = await send(world, cashier, addition(2));
    const before = billHeld(world, cashier);
    const writes = cashier.writes().length;
    world.setCommitFault(cashier, { kind: 'delay', delayMs: SLOW_MS });
    const at = world.now();
    const expectNothingYet = (status: string): void => {
      expect(cashier.card()).toMatchObject({
        requestId: card.requestId,
        status,
        origin: null,
        actions: [],
      });
      expect(billHeld(world, cashier)).toEqual(before);
      expect(cashier.writes()).toHaveLength(writes);
    };

    expect(await cashier.approve(card)).toEqual(APPLIED);
    expectNothingYet('APPROVED_PENDING');
    await world.passUntil(at + GIVE_UP_MS - 1);
    expectNothingYet('APPROVED_PENDING');
    await world.passUntil(at + GIVE_UP_MS);
    expectNothingYet('UNCERTAIN');
    expect(await cashier.ready()).toEqual(REQUEST_OPEN);
    // A second approval waits behind the write like everything else that decides a request.
    const again = cashier.post(cashier.commands.applyRequest());
    await world.passUntil(at + SLOW_MS - 1);
    expectNothingYet('UNCERTAIN');

    world.clearFaults(cashier);
    await world.passUntil(at + SLOW_MS);
    expect((await again.done()).outcome, 'an approval of what was uncertain').toBe('rejected');
    expect(activeLines(world, cashier).map(({ quantity }) => quantity)).toEqual([2]);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expectShownBeforeClaimed(cashier, card.requestId);
    expect(statusesShown(cashier, card.requestId)).toEqual([
      'QUEUED',
      'DELIVERED',
      'APPROVED_PENDING',
      'UNCERTAIN',
      'VERIFIED',
    ]);
    await world.pass(60_000);
    expect(cashier.writes().length - writes, 'one write in all').toBe(1);
    expect(billHeld(world, cashier)).toMatchObject({
      state: 'SCANNING',
      totalPaise: SAMPLE_PAISE + 2 * ADDED_PAISE,
    });
    expect(await cashier.ready()).toEqual(APPLIED);
  });

  it.each([
    { rejection: 'unknownItem', failedReason: 'registerRejected' },
    { rejection: 'basketClosed', failedReason: 'basketClosed' },
    { rejection: 'quantityOutOfRange', failedReason: 'quantityOutOfRange' },
  ] as const)(
    '[T08] a write that the register rejects as $rejection: the request has failed with the reason $failedReason, the bill is as it was, and a new request then works',
    async ({ rejection, failedReason }) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      const card = await send(world, cashier, ONE_MORE_ITEM);
      const before = billHeld(world, cashier);
      const writes = cashier.writes().length;
      world.setCommitFault(cashier, { kind: 'reject', rejection });
      expect(await cashier.approve(card)).toEqual(APPLIED);
      expect(cardOf(cashier, card.requestId)).toMatchObject({
        status: 'FAILED',
        failedReason,
        origin: null,
        actions: [],
      });
      trapWrites(world, cashier);
      await world.pass(60_000);
      await expectNothingTrapped(world, cashier);
      await expectCardDead(cashier, card);
      expect(billHeld(world, cashier)).toEqual(before);
      expect(cashier.writes()).toHaveLength(writes);

      const fresh = await send(world, cashier, ONE_MORE_ITEM);
      expect(fresh.requestId).not.toBe(card.requestId);
      expect(await cashier.approve(fresh)).toEqual(APPLIED);
      expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
      expect(activeLines(world, cashier).map(({ quantity }) => quantity)).toEqual([1]);
      expect(cashier.writes().length - writes).toBe(1);
    },
  );

  it('[T08] the item was added and the confirmation lost: the request is done by what the register shows, the item is there once, and no second write reaches the register', async () => {
    const world = await openWorld();
    const cashier = await laneWithSample(world);
    const card = await send(world, cashier, addition(2));
    const writes = cashier.writes().length;
    trapSecondWrite(world, cashier);
    world.setCommitFault(cashier, { kind: 'appliedUnconfirmed' });
    expect(await cashier.approve(card)).toEqual(APPLIED);
    expect(cashier.writes().length - writes).toBe(1);

    await world.pass(GIVE_UP_MS);
    expect(cashier.card()).toMatchObject({
      requestId: card.requestId,
      status: 'VERIFIED',
      origin: 'COMMAND',
      actions: [],
    });
    expectShownBeforeClaimed(cashier, card.requestId);
    await world.pass(60_000);
    await expectNothingTrapped(world, cashier);
    expect(activeLines(world, cashier).map(({ quantity }) => quantity)).toEqual([2]);
    expect(billHeld(world, cashier).totalPaise).toBe(SAMPLE_PAISE + 2 * ADDED_PAISE);
    expect(cashier.writes().length - writes, 'changes of the bill').toBe(1);
  });

  it('[T08] the item was not added and nobody knows: the request stays uncertain and blocks Ready however long it takes, and nothing is written again', async () => {
    const world = await openWorld();
    const cashier = await laneWithSample(world);
    const card = await send(world, cashier, ONE_MORE_ITEM);
    const before = billHeld(world, cashier);
    world.setCommitFault(cashier, { kind: 'lost' });
    expect(await cashier.approve(card)).toEqual(APPLIED);
    trapWrites(world, cashier);

    await world.pass(300_000);
    expect(cashier.card()).toMatchObject({ status: 'UNCERTAIN', origin: null, actions: [] });
    expect(await cashier.ready()).toEqual(REQUEST_OPEN);
    await expectNothingTrapped(world, cashier);
    expect(billHeld(world, cashier)).toEqual(before);
    expect(activeLines(world, cashier)).toEqual([]);
  });

  it('[T08] with a call on the lane and a slow register: the wait and the doubt are said, and nothing of the item before the bill shows it; then the caller is told of it once and hears the new total', async () => {
    const world = await openWorld();
    const { cashier, caller } = await openParty(world, NUMBER_A);
    const card = await send(world, cashier, ONE_MORE_ITEM);
    await caller.hearEverythingOut();
    caller.heard();
    world.setCommitFault(cashier, { kind: 'delay', delayMs: SLOW_MS });
    const at = world.now();
    const linesBefore = caller.lines().length;

    expect(await cashier.approve(card)).toEqual(APPLIED);
    await world.passUntil(at + NOTICE_MS - 1);
    expect(caller.heard()).toEqual([]);
    await world.passUntil(at + NOTICE_MS);
    expect(caller.heard()).toEqual([APPROVED_WAITING]);
    await world.passUntil(at + GIVE_UP_MS);
    expect(caller.heard()).toEqual([UNCERTAIN_LINE]);
    await caller.hearEverythingOut();
    await world.passUntil(at + SLOW_MS - 1);
    expect(caller.heard()).toEqual([]);
    const meanwhile = caller.lines().slice(linesBefore);
    expect(
      meanwhile.filter((line) => CLAIM.test(line) || /filter coffee/i.test(line)),
      'lines that claim what the register has not made',
    ).toEqual([]);
    expect(caller.read(), 'nothing on the bill has changed').toEqual([]);

    world.clearFaults(cashier);
    await world.passUntil(at + SLOW_MS);
    await hearUntilSilent(world, caller);
    expect(caller.heard(), 'the outcome, once').toHaveLength(1);
    const since = caller.lines().slice(linesBefore + meanwhile.length);
    expect(
      since.filter((line) => /filter coffee/i.test(line)),
      'the added item, told once',
    ).toHaveLength(1);
    expect(since.filter((line) => line.includes(inWords(140_000)))).toHaveLength(1);
  });
});

describe('[T08] a topic is never written to the bill', () => {
  it.each(
    SOME_TOPICS.flatMap((asked) => [
      { named: asked.named, asked, press: 'closeReview', end: 'REVIEWED_NO_CHANGE' } as const,
      { named: asked.named, asked, press: 'decline', end: 'DECLINED' } as const,
    ]),
  )(
    '[T08] $named, delivered, checked with the shopper and ended by $press: $end, with every approval refused, the bill as it was and no write sent to the register',
    async ({ asked, press, end }) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      const before = billHeld(world, cashier);
      const writes = cashier.writes();
      trapWrites(world, cashier);
      const expectBillAsItWas = (): void => {
        expect(billHeld(world, cashier)).toEqual(before);
        expect(cashier.writes()).toEqual(writes);
      };

      const card = await send(world, cashier, asked);
      expectBillAsItWas();
      expect(await cashier.approve(card)).toEqual(NOT_ALLOWED);
      expect(cashier.card(), 'after the refused approval').toEqual(card);
      expect(await cashier.discuss()).toEqual(APPLIED);
      expectBillAsItWas();
      const discussed = cashier.card();
      expect(await cashier.approve()).toEqual(NOT_ALLOWED);
      expect(cashier.card(), 'after the refused approval').toEqual(discussed);

      expect(await cashier[press]()).toEqual(APPLIED);
      expect(cashier.card()).toMatchObject({
        requestId: card.requestId,
        status: end,
        origin: null,
        failedReason: null,
        actions: [],
      });
      expect(requestOf(world, cashier, card.requestId)).toMatchObject({
        status: end,
        commandId: null,
      });
      await expectCardDead(cashier, card, discussed);
      await world.pass(60_000);
      expectBillAsItWas();
      await expectNothingTrapped(world, cashier);
      expectBillAsItWas();
      expect(await cashier.scan(ITEMS.tea), 'and the register still works').toEqual(APPLIED);
    },
  );

  it.each(SOME_TOPICS)(
    '[T08] $named, with a call on the lane, marked as done: one line for each step, none of which says that the bill changed or that anything was paid, and nothing of the bill is read again',
    async (asked) => {
      const world = await openWorld();
      const { cashier, caller } = await openParty(world, NUMBER_A);
      const before = billHeld(world, cashier);
      await send(world, cashier, asked);
      await caller.hearEverythingOut();
      caller.heard();

      const said: string[] = [];
      for (const press of ['discuss', 'closeReview'] as const) {
        expect(await cashier[press]()).toEqual(APPLIED);
        await hearUntilSilent(world, caller);
        const lines = caller.heard();
        expect(lines, `of ${press}`).toHaveLength(1);
        said.push(...lines);
      }
      expect(said.filter((line) => CLAIM.test(line) || /\bpaid|\bpayment/i.test(line))).toEqual([]);
      expect(caller.read(), 'nothing on the bill has changed').toEqual([]);
      expect(billHeld(world, cashier)).toEqual(before);
    },
  );
});
